/**
 * Regressions from the activation drive in a disposable systemd 255 container (Workstream D):
 * the merged unit could not start because os.homedir() throws under DynamicUser without
 * nss-systemd, and because systemd hands LoadCredential= copies over as 0440 + ACL, which the
 * notifier's own 0600 rule refused. Every secret is FAKE-*-not-real.
 */
import { describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { assertPrivateFile, ConfigError, expandHome, loadConfig, parseConfig } from "../src/config.js";
import { credentialFile, tempDir, writePrivate } from "./helpers.js";

const noHome = (): string => { throw new Error("uv_os_homedir returned ENOENT"); };
const base = {
  plane: { url: "http://127.0.0.1:4176", credentialFile: "$CREDENTIALS_DIRECTORY/plane-credential.json" },
  stateFile: "/var/lib/aos-notifier/state.json",
  sinks: [{ kind: "ntfy", name: "phone", topicUrl: "https://ntfy.example.invalid/FAKE-topic-not-real" }],
};

describe("no home directory needed", () => {
  it("parses a config of absolute and credential paths without looking up the home directory", () => {
    const c = parseConfig(base, noHome, { CREDENTIALS_DIRECTORY: "/run/credentials/aos-notifier.service" });
    expect(c.plane.credentialFile).toBe("/run/credentials/aos-notifier.service/plane-credential.json");
  });
  it("still looks it up for a ~/ path", () => {
    expect(() => expandHome("~/x", noHome, {})).toThrow("ENOENT");
    expect(expandHome("~/x", "/home/fake", {})).toBe("/home/fake/x");
  });
});

describe("LoadCredential= copies", () => {
  function copyIn(dir: string, mode: number): string {
    const p = join(dir, "notifier.json");
    writeFileSync(p, JSON.stringify(base), { mode: 0o600 });
    chmodSync(p, mode);
    return p;
  }
  it("accepts a read-only 0440 copy only inside $CREDENTIALS_DIRECTORY", () => {
    const creds = tempDir();
    const p = copyIn(creds, 0o440);
    expect(() => assertPrivateFile(p, "notifier config", { CREDENTIALS_DIRECTORY: creds })).not.toThrow();
    expect(loadConfig(p, noHome, { CREDENTIALS_DIRECTORY: creds }).plane.credentialFile).toBe(resolve(creds, "plane-credential.json"));
    // The same file outside the credential directory is a group-readable file: refused.
    expect(() => assertPrivateFile(p, "notifier config", {})).toThrow(ConfigError);
    expect(() => assertPrivateFile(p, "notifier config", { CREDENTIALS_DIRECTORY: tempDir() })).toThrow("chmod 600");
  });
  it.each([
    ["other-readable", 0o444],
    ["group-writable", 0o460],
    ["owner-writable", 0o640],
  ])("refuses a %s copy even inside $CREDENTIALS_DIRECTORY", (_label, mode) => {
    const creds = tempDir();
    expect(() => assertPrivateFile(copyIn(creds, mode), "notifier config", { CREDENTIALS_DIRECTORY: creds })).toThrow(ConfigError);
  });
  it("refuses a symlink inside $CREDENTIALS_DIRECTORY", () => {
    const creds = tempDir();
    const target = writePrivate(join(tempDir(), "real.json"), base);
    symlinkSync(target, join(creds, "link.json"));
    expect(() => assertPrivateFile(join(creds, "link.json"), "notifier config", { CREDENTIALS_DIRECTORY: creds })).toThrow(ConfigError);
  });
});

describe("SMTP AUTH", () => {
  it("refuses a username and password with security none", () => {
    const raw = { ...base, sinks: [{ kind: "smtp", host: "127.0.0.1", port: 2525, security: "none", username: "u", password: "FAKE-smtp-password-not-real", from: "a@b.invalid", to: ["c@d.invalid"] }] };
    expect(() => parseConfig(raw, noHome, { CREDENTIALS_DIRECTORY: "/x" })).toThrow("never sent in plaintext");
  });
});

describe("--check-sources (the unit's ExecStartPre=+)", () => {
  const main = resolve(__dirname, "../src/main.ts");
  function sources(): { dir: string; config: string; credential: string } {
    const dir = join(tempDir(), "etc-aos-notifier");
    mkdirSync(dir, { mode: 0o700 });
    chmodSync(dir, 0o700);
    return { dir, config: writePrivate(join(dir, "notifier.json"), base), credential: credentialFile(dir) };
  }
  const check = (s: { config: string; credential: string }) =>
    spawnSync(process.execPath, ["--import", "tsx", main, "--check-sources", "--config", s.config, "--credential", s.credential], { encoding: "utf8", env: { PATH: process.env.PATH } });

  it("passes private sources and names only the key id and grants", () => {
    const r = check(sources());
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("sources ok");
    expect(r.stdout + r.stderr).not.toMatch(/FAKE-[A-Za-z0-9-]*-not-real/);
  });
  it.each([
    ["a group-readable config", (s: ReturnType<typeof sources>) => chmodSync(s.config, 0o640), "Unsafe notifier config"],
    ["a group-readable credential", (s: ReturnType<typeof sources>) => chmodSync(s.credential, 0o640), "Unsafe plane credential file"],
    ["a group-readable directory", (s: ReturnType<typeof sources>) => chmodSync(s.dir, 0o750), "Unsafe directory"],
    ["a credential with a write grant", (s: ReturnType<typeof sources>) => { credentialFile(s.dir, ["tasks.read", "commands.write"]); }, "more than read grants"],
  ])("refuses %s with exit 2", (_label, spoil, message) => {
    const s = sources();
    spoil(s);
    const r = check(s);
    expect(r.status).toBe(2);
    expect(r.stdout + r.stderr).toContain(message);
    expect(r.stdout + r.stderr).not.toMatch(/FAKE-[A-Za-z0-9-]*-not-real/);
  });
});

describe("--test outside systemd", () => {
  const main = resolve(__dirname, "../src/main.ts");
  it("sends the test message without $CREDENTIALS_DIRECTORY set", async () => {
    const { createServer } = await import("node:http");
    const got: string[] = [];
    const srv = createServer((req, res) => { got.push(String(req.headers.title)); res.writeHead(200).end("{}"); });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    try {
      const port = (srv.address() as { port: number }).port;
      const config = writePrivate(join(tempDir(), "notifier.json"), {
        ...base, sinks: [{ kind: "ntfy", name: "phone", topicUrl: `http://127.0.0.1:${port}/FAKE-topic-not-real` }],
      });
      const r = await new Promise<{ status: number | null; out: string }>((done) => {
        const c = spawn(process.execPath, ["--import", "tsx", main, "--config", config, "--test"], { env: { PATH: process.env.PATH } });
        let out = ""; c.stdout.on("data", (d) => (out += d)); c.stderr.on("data", (d) => (out += d));
        c.on("close", (status) => done({ status, out }));
      });
      expect(r.status).toBe(0);
      expect(r.out).toContain("test sent via phone");
      expect(got).toEqual(["aos: notifier test"]);
    } finally { srv.close(); }
  });
});
