import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { ConfigError, loadConfig, parseConfig } from "../src/config.js";
import { isReadOnly, readNotifierSecret } from "../src/plane.js";
import { formatMail, ntfySink, smtpSink } from "../src/sinks.js";
import { credentialFile, fakeSmtp, tempDir, writePrivate } from "./helpers.js";

const base = {
  plane: { url: "http://127.0.0.1:4176", credentialFile: "/tmp/FAKE/api-credential.notifier.json" },
  stateFile: "/tmp/FAKE/state.json",
  sinks: [{ kind: "ntfy", topicUrl: "https://ntfy.example.invalid/FAKE-topic-not-real" }],
};

describe("config", () => {
  it("parses defaults and expands ~", () => {
    const c = parseConfig({ ...base, stateFile: "~/.local/state/aos-notifier/state.json" }, "/home/fake");
    expect(c.pollSeconds).toBe(30);
    expect(c.notify).toEqual({ needsYou: true, morningReport: true });
    expect(c.limitPausedCooldownMinutes).toBe(60);
    expect(c.stateFile).toBe("/home/fake/.local/state/aos-notifier/state.json");
    expect(c.sinks[0]).toMatchObject({ kind: "ntfy", name: "ntfy-0" });
  });

  it("reads limitPausedCooldownMinutes, with 0 turning the cooldown off, and refuses a bad value", () => {
    expect(parseConfig({ ...base, limitPausedCooldownMinutes: 0 }).limitPausedCooldownMinutes).toBe(0);
    expect(parseConfig({ ...base, limitPausedCooldownMinutes: 15 }).limitPausedCooldownMinutes).toBe(15);
    for (const v of [-1, 10081, "60", null, Number.NaN]) expect(() => parseConfig({ ...base, limitPausedCooldownMinutes: v })).toThrow("limitPausedCooldownMinutes");
  });

  it.each([
    ["a non-loopback plane", { ...base, plane: { ...base.plane, url: "http://10.0.0.1:4176" } }, "plane.url"],
    ["an https plane", { ...base, plane: { ...base.plane, url: "https://127.0.0.1:4176" } }, "plane.url"],
    ["plain-http ntfy off loopback", { ...base, sinks: [{ kind: "ntfy", topicUrl: "http://ntfy.example.invalid/t" }] }, "https"],
    ["ntfy URL with credentials", { ...base, sinks: [{ kind: "ntfy", topicUrl: "https://u:p@ntfy.example.invalid/t" }] }, "no credentials"],
    ["smtp none off loopback", { ...base, sinks: [{ kind: "smtp", host: "smtp.example.invalid", port: 25, security: "none", from: "a@b.invalid", to: ["c@d.invalid"] }] }, "loopback"],
    ["smtp user without password", { ...base, sinks: [{ kind: "smtp", host: "smtp.example.invalid", port: 465, security: "tls", username: "u", from: "a@b.invalid", to: ["c@d.invalid"] }] }, "both"],
    ["no sinks", { ...base, sinks: [] }, "at least one"],
    ["duplicate sink names", { ...base, sinks: [{ kind: "ntfy", name: "x", topicUrl: "https://n.invalid/a" }, { kind: "ntfy", name: "x", topicUrl: "https://n.invalid/b" }] }, "duplicate"],
    ["poll too fast", { ...base, pollSeconds: 1 }, "pollSeconds"],
  ])("refuses %s", (_label, raw, message) => {
    expect(() => parseConfig(raw)).toThrow(ConfigError);
    expect(() => parseConfig(raw)).toThrow(message);
  });

  it("refuses a config file readable by group or others", () => {
    const dir = tempDir();
    const path = join(dir, "notifier.json");
    writeFileSync(path, JSON.stringify(base));
    chmodSync(path, 0o644);
    expect(() => loadConfig(path)).toThrow("chmod 600");
    chmodSync(path, 0o600);
    expect(loadConfig(path).plane.url).toBe("http://127.0.0.1:4176");
  });
});

describe("credential", () => {
  it("accepts a tasks.read-only secret", () => {
    expect(readNotifierSecret(credentialFile(tempDir())).kid).toBe("k_notifier_fake");
  });

  it("refuses a secret that can write", () => {
    expect(isReadOnly(["tasks.read", "commands.write"])).toBe(false);
    expect(() => readNotifierSecret(credentialFile(tempDir(), ["tasks.read", "commands.write"]))).toThrow("more than read grants (commands.write)");
    expect(() => readNotifierSecret(credentialFile(tempDir(), ["tasks.read", "events.stream"]))).toThrow("more than read grants");
  });

  it("refuses a credential without tasks.read, or with loose permissions", () => {
    expect(() => readNotifierSecret(credentialFile(tempDir(), ["models.read"]))).toThrow("holds tasks.read");
    const path = credentialFile(tempDir());
    chmodSync(path, 0o640);
    expect(() => readNotifierSecret(path)).toThrow("chmod 600");
  });

  it("skips an expired secret", () => {
    const path = writePrivate(join(tempDir(), "c.json"), { version: 1, secrets: [{ kid: "old", secret: "FAKE-old-not-real", capabilities: ["tasks.read"], notAfter: "2026-01-01T00:00:00Z" }] });
    expect(() => readNotifierSecret(path, new Date("2026-12-08T00:00:00Z"))).toThrow("no active secret");
  });
});

describe("ntfy sink", () => {
  let server: Server | undefined;
  afterEach(() => new Promise<void>((r) => (server ? server.close(() => r()) : r())));

  it("posts the message with title, priority, tags, click and bearer", async () => {
    const seen: Array<{ url?: string; headers: Record<string, unknown>; body: string }> = [];
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => { seen.push({ url: req.url, headers: req.headers, body }); res.writeHead(200).end("{}"); });
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    const { port } = server.address() as AddressInfo;
    const sink = ntfySink({ kind: "ntfy", name: "phone", topicUrl: `http://127.0.0.1:${port}/FAKE-topic-not-real`, token: "FAKE-ntfy-token-not-real" });
    await sink.send({ title: "aos: task t1 needs you", body: "Task t1 needs you: an approval is waiting.", link: "https://web.example.invalid/#/missions/t1", priority: "high", tags: ["aos", "awaiting-approval"] });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("/FAKE-topic-not-real");
    expect(seen[0]!.body).toBe("Task t1 needs you: an approval is waiting.");
    expect(seen[0]!.headers).toMatchObject({ title: "aos: task t1 needs you", priority: "high", tags: "aos,awaiting-approval", click: "https://web.example.invalid/#/missions/t1", authorization: "Bearer FAKE-ntfy-token-not-real" });
  });

  it("reports an HTTP failure without the topic URL", async () => {
    server = createServer((_req, res) => res.writeHead(403).end());
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    const { port } = server.address() as AddressInfo;
    const sink = ntfySink({ kind: "ntfy", name: "phone", topicUrl: `http://127.0.0.1:${port}/FAKE-topic-not-real` });
    const err = await sink.send({ title: "t", body: "b", priority: "default", tags: [] }).catch((e: Error) => e);
    expect(String(err)).toContain("ntfy sink phone: HTTP 403");
    expect(String(err)).not.toContain("FAKE-topic");
  });
});

describe("smtp sink", () => {
  it("delivers one mail over a loopback server with AUTH PLAIN", async () => {
    const auth = Buffer.from("\0FAKE-user\0FAKE-smtp-password-not-real").toString("base64");
    const smtp = await fakeSmtp({ requireAuth: auth });
    try {
      const sink = smtpSink({ kind: "smtp", name: "mail", host: "127.0.0.1", port: smtp.port, security: "none", username: "FAKE-user", password: "FAKE-smtp-password-not-real", from: "aos@example.invalid", to: ["me@example.invalid"] });
      await sink.send({ title: "aos: task t1 needs you", body: "Task t1 needs you.\n.leading dot", priority: "high", tags: [] });
      expect(smtp.mails).toHaveLength(1);
      expect(smtp.mails[0]).toContain("Subject: aos: task t1 needs you");
      expect(smtp.mails[0]).toContain("\r\n..leading dot");
      expect(smtp.lines.filter((l) => /^(MAIL|RCPT)/.test(l))).toEqual(["MAIL FROM:<aos@example.invalid>", "RCPT TO:<me@example.invalid>"]);
    } finally { await smtp.close(); }
  });

  it("fails on a refused login and never echoes the AUTH line", async () => {
    const smtp = await fakeSmtp({ requireAuth: "something-else" });
    try {
      const sink = smtpSink({ kind: "smtp", name: "mail", host: "127.0.0.1", port: smtp.port, security: "none", username: "FAKE-user", password: "FAKE-smtp-password-not-real", from: "aos@example.invalid", to: ["me@example.invalid"] });
      const err = await sink.send({ title: "t", body: "b", priority: "default", tags: [] }).catch((e: Error) => e);
      expect(String(err)).toContain("smtp sink mail: AUTH: SMTP 535");
      expect(smtp.mails).toHaveLength(0);
    } finally { await smtp.close(); }
  });

  it("formats ASCII-only headers and body", () => {
    const mail = formatMail({ kind: "smtp", name: "m", host: "h", port: 1, security: "tls", from: "a@b.invalid", to: ["c@d.invalid"] }, { title: "x\r\nBcc: e@f.invalid", body: "café", priority: "default", tags: [] }, new Date("2026-12-08T00:00:00Z"), "id");
    expect(mail).toContain("Subject: x??Bcc: e@f.invalid");
    expect(mail).not.toMatch(/\r\nBcc:/);
    expect(mail).toContain("\r\ncaf?");
  });
});
