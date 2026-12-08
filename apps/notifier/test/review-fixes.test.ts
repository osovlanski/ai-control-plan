/**
 * Regressions for the PR #381 review (M1, M2, L1, L4, L6), including the reviewer's hostile cases.
 * Every secret is FAKE-*-not-real. The TLS tests make a throwaway self-signed certificate with
 * openssl and pass it to the sink as its only CA.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer as createTcpServer, type AddressInfo, type Socket } from "node:net";
import { createServer as createTlsServer, TLSSocket } from "node:tls";
import { join } from "node:path";
import { loadConfig, parseConfig } from "../src/config.js";
import { pollOnce, type PollDeps } from "../src/notifier.js";
import { planeReader, readNotifierSecret } from "../src/plane.js";
import { smtpSink } from "../src/sinks.js";
import { emptyState, readState, writeState, type NotifierState } from "../src/state.js";
import { credentialFile, FAKE_SECRET, fakePlane, FakeSink, tempDir, writePrivate } from "./helpers.js";

const GOAL = "FAKE goal not-real";
const needing = (rule = "awaiting-approval") => ({ id: "t1", goal: GOAL, stage: { value: "needs-you", rule } });

describe("M1: a recorded send reaches disk even when a later read fails", () => {
  let plane: Awaited<ReturnType<typeof fakePlane>>;
  let dir: string;
  let sink: FakeSink;
  let state: NotifierState;
  let path: string;
  beforeEach(async () => { plane = await fakePlane(); dir = tempDir(); sink = new FakeSink("fake"); state = emptyState(); path = join(dir, "state", "state.json"); });
  afterEach(() => plane.close());
  const deps = (): PollDeps => {
    const cred = credentialFile(dir);
    return {
      plane: planeReader(plane.origin, () => readNotifierSecret(cred).secret), sinks: [sink], state,
      notify: { needsYou: true, morningReport: true }, now: () => new Date("2026-12-08T08:00:00Z"), log: () => undefined,
      persist: () => writeState(path, state),
    };
  };

  it("H1: report read throws after the send; a restart does not resend", async () => {
    plane.state.tasks = [needing()];
    plane.state.report = "not-an-object" as unknown as Record<string, unknown>;
    await expect(pollOnce(deps())).rejects.toThrow("autopilot/report");
    expect(sink.messages).toHaveLength(1);
    // Restart: only what is on disk survives.
    state = readState(path);
    expect(Object.keys(state.sent)).toEqual(["task:t1"]);
    plane.state.report = { window: null, outcomes: {}, attempts: [], unresolvedEffects: [], autopilot: { status: "idle", stopReason: null } };
    await pollOnce(deps());
    expect(sink.messages).toHaveLength(1);
  });

  it("persists the prune when a task leaves needs-you", async () => {
    plane.state.tasks = [needing()];
    await pollOnce(deps());
    plane.state.tasks = [{ id: "t1", goal: GOAL, stage: { value: "done", rule: "terminal" } }];
    plane.state.report = "not-an-object" as unknown as Record<string, unknown>;
    await expect(pollOnce(deps())).rejects.toThrow();
    expect(readState(path).sent).toEqual({});
  });
});

describe("L6: a corrupt state file", () => {
  it("is moved aside and the notifier starts empty instead of exiting", () => {
    const dir = tempDir();
    const p = join(dir, "s.json");
    writeFileSync(p, '{"version":1,"sent":{', { mode: 0o600 });
    const logs: string[] = [];
    expect(readState(p, new Date("2026-12-08T08:00:00.000Z"), (l) => logs.push(l))).toEqual(emptyState());
    expect(existsSync(p)).toBe(false);
    expect(readdirSync(dir)).toEqual(["s.json.corrupt-2026-12-08T08-00-00-000Z"]);
    expect(logs[0]).toContain("moved it to");
  });
});

describe("L1: config errors never echo file content", () => {
  it("withholds the JSON parser's snippet, which would quote a password", () => {
    const p = writePrivate(join(tempDir(), "notifier.json"), '{"sinks":[{"kind":"smtp","password":FAKE-smtp-password-not-real}]}');
    let message = "";
    try { loadConfig(p); } catch (e) { message = (e as Error).message; }
    expect(message).toContain("is not valid JSON");
    expect(message).not.toContain("FAKE-smtp");
    expect(message).not.toContain("password");
  });

  it("validation errors name the field, never its value", () => {
    const raw = {
      plane: { url: "http://127.0.0.1:4176", credentialFile: "/tmp/FAKE/c.json" }, stateFile: "/tmp/FAKE/s.json",
      sinks: [{ kind: "ntfy", topicUrl: "https://u:FAKE-ntfy-password-not-real@ntfy.example.invalid/FAKE-topic-not-real" }],
    };
    let message = "";
    try { parseConfig(raw); } catch (e) { message = (e as Error).message; }
    expect(message).toContain("sinks[0].topicUrl");
    expect(message).not.toContain("FAKE-");
  });
});

describe("$CREDENTIALS_DIRECTORY paths (systemd LoadCredential=)", () => {
  const raw = (cred: string) => ({ plane: { url: "http://127.0.0.1:4176", credentialFile: cred }, stateFile: "/var/lib/aos-notifier/state.json", sinks: [{ kind: "ntfy", topicUrl: "https://ntfy.example.invalid/FAKE-topic-not-real" }] });
  it("expands under systemd and refuses outside it", () => {
    expect(parseConfig(raw("$CREDENTIALS_DIRECTORY/plane-credential.json"), "/home/fake", { CREDENTIALS_DIRECTORY: "/run/credentials/aos-notifier.service" }).plane.credentialFile)
      .toBe("/run/credentials/aos-notifier.service/plane-credential.json");
    expect(() => parseConfig(raw("$CREDENTIALS_DIRECTORY/plane-credential.json"), "/home/fake", {})).toThrow("not set");
  });
});

describe("L4: a credential rotated to write grants keeps its reason", () => {
  it("says the secret holds more than read grants, not 'no answer from the plane'", async () => {
    const plane = await fakePlane();
    try {
      const cred = credentialFile(tempDir());
      const reader = planeReader(plane.origin, () => readNotifierSecret(cred).secret);
      await reader.tasks();
      writeFileSync(cred, JSON.stringify({ version: 1, secrets: [{ kid: "k", secret: FAKE_SECRET, capabilities: ["tasks.read", "commands.write"], notAfter: null }] }), { mode: 0o600 });
      chmodSync(cred, 0o600);
      await expect(reader.tasks()).rejects.toThrow("more than read grants (commands.write)");
    } finally { await plane.close(); }
  });
});

describe("M2 and TLS transports", () => {
  let key: Buffer;
  let cert: Buffer;
  beforeAll(() => {
    const dir = tempDir();
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost",
      "-addext", "subjectAltName=DNS:localhost", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem")], { stdio: "ignore" });
    key = readFileSync(join(dir, "key.pem"));
    cert = readFileSync(join(dir, "cert.pem"));
  });
  const message = { title: "aos: task t1 needs you", body: "Task t1 needs you.", priority: "default" as const, tags: [] };

  /** A server that answers SMTP lines; `refuse` makes it 554 everything except EHLO/QUIT. */
  function answer(write: (s: string) => void, mails: string[], opts: { refuse?: boolean } = {}) {
    let buf = ""; let inData = false; let data: string[] = [];
    return (chunk: string) => {
      buf += chunk;
      let cut: number;
      while ((cut = buf.indexOf("\r\n")) >= 0) {
        const line = buf.slice(0, cut); buf = buf.slice(cut + 2);
        if (inData) { if (line === ".") { inData = false; mails.push(data.join("\r\n")); data = []; write("250 queued\r\n"); } else data.push(line); continue; }
        const verb = line.split(" ")[0]!.toUpperCase();
        if (verb === "EHLO") write("250-fake.smtp\r\n250 AUTH PLAIN\r\n");
        else if (verb === "QUIT") write("221 bye\r\n");
        else if (opts.refuse) write("554 refused\r\n");
        else if (verb === "AUTH") write("235 ok\r\n");
        else if (verb === "MAIL" || verb === "RCPT") write("250 ok\r\n");
        else if (verb === "DATA") { inData = true; write("354 go\r\n"); }
        else write("502 no\r\n");
      }
    };
  }

  /** STARTTLS server. `inject` is written in plaintext right after the 220 to STARTTLS. */
  async function starttlsServer(opts: { inject?: string; refuseAfterTls?: boolean }) {
    const mails: string[] = [];
    const postTls: string[] = [];
    const server = createTcpServer((raw: Socket) => {
      raw.setEncoding("utf8");
      raw.on("error", () => undefined);
      raw.write("220 fake ready\r\n");
      let buf = "";
      const onPlain = (chunk: string) => {
        buf += chunk;
        let cut: number;
        while ((cut = buf.indexOf("\r\n")) >= 0) {
          const line = buf.slice(0, cut); buf = buf.slice(cut + 2);
          if (line.startsWith("EHLO")) raw.write("250-fake\r\n250 STARTTLS\r\n");
          else if (line === "STARTTLS") {
            raw.removeListener("data", onPlain);
            raw.write(`220 go ahead\r\n${opts.inject ?? ""}`);
            const tls = new TLSSocket(raw, { isServer: true, key, cert });
            tls.setEncoding("utf8");
            tls.on("error", () => undefined);
            const handle = answer((s) => tls.write(s), mails, { refuse: opts.refuseAfterTls });
            tls.on("data", (c: string) => { postTls.push(c); handle(c); });
            return;
          }
        }
      };
      raw.on("data", onPlain);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    return { port: (server.address() as AddressInfo).port, mails, postTls, close: () => new Promise<void>((r) => server.close(() => r())) };
  }

  it("H4: plaintext replies pipelined after 220 STARTTLS fail the send instead of being trusted", async () => {
    const s = await starttlsServer({ inject: "250 INJECTED-EHLO\r\n250 INJECTED-MAIL\r\n250 INJECTED-RCPT\r\n354 INJECTED-DATA\r\n250 INJECTED-QUEUED\r\n", refuseAfterTls: true });
    try {
      const sink = smtpSink({ kind: "smtp", name: "mail", host: "localhost", port: s.port, security: "starttls", from: "a@example.invalid", to: ["b@example.invalid"] }, 5000, { ca: cert });
      await expect(sink.send(message)).rejects.toThrow(/smtp sink mail: STARTTLS: the server sent data after its 220/);
      expect(s.mails).toHaveLength(0);
    } finally { await s.close(); }
  });

  it("a post-TLS refusal fails the send (no reply is trusted that did not come over TLS)", async () => {
    const s = await starttlsServer({ refuseAfterTls: true });
    try {
      const sink = smtpSink({ kind: "smtp", name: "mail", host: "localhost", port: s.port, security: "starttls", from: "a@example.invalid", to: ["b@example.invalid"] }, 5000, { ca: cert });
      await expect(sink.send(message)).rejects.toThrow("smtp sink mail: MAIL FROM: SMTP 554");
    } finally { await s.close(); }
  });

  it("STARTTLS delivers, with AUTH only after the upgrade", async () => {
    const s = await starttlsServer({});
    try {
      const sink = smtpSink({ kind: "smtp", name: "mail", host: "localhost", port: s.port, security: "starttls", username: "FAKE-user", password: "FAKE-smtp-password-not-real", from: "a@example.invalid", to: ["b@example.invalid"] }, 5000, { ca: cert });
      await sink.send(message);
      expect(s.mails).toHaveLength(1);
      expect(s.postTls.join("")).toContain("AUTH PLAIN");
    } finally { await s.close(); }
  });

  it("STARTTLS refuses a certificate it cannot verify", async () => {
    const s = await starttlsServer({});
    try {
      const sink = smtpSink({ kind: "smtp", name: "mail", host: "localhost", port: s.port, security: "starttls", from: "a@example.invalid", to: ["b@example.invalid"] }, 5000);
      await expect(sink.send(message)).rejects.toThrow("smtp sink mail:");
      expect(s.mails).toHaveLength(0);
    } finally { await s.close(); }
  });

  it("implicit TLS delivers", async () => {
    const mails: string[] = [];
    const server = createTlsServer({ key, cert }, (sock) => {
      sock.setEncoding("utf8");
      sock.on("error", () => undefined);
      sock.write("220 fake ready\r\n");
      sock.on("data", answer((x) => sock.write(x), mails));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const sink = smtpSink({ kind: "smtp", name: "mail", host: "localhost", port: (server.address() as AddressInfo).port, security: "tls", from: "a@example.invalid", to: ["b@example.invalid"] }, 5000, { ca: cert });
      await sink.send(message);
      expect(mails).toHaveLength(1);
    } finally { await new Promise<void>((r) => server.close(() => r())); }
  });
});
