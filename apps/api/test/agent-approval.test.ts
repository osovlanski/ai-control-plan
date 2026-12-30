// The two scripts that prepare an agent's approval and its install (scripts/agent-release.mjs, scripts/agent-enable.mjs).
// Everything is made up: a small Cockpit repository, a stand-in Cockpit and a throwaway config.
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, onTestFinished } from "vitest";
import { parse } from "yaml";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
type Approval = { id: string; packageDigest: string; tools: string[]; readTools?: string[] };
type Prepared = { text: string; changed: boolean; digest: string; dropped: string[]; asked: string[]; html: string };
const { prepare, approvalOf, RELEASES_FILE } = (await import(path.join(root, "scripts/agent-release.mjs"))) as {
  prepare: (o: { cockpit: string; agent: string; noQuestion?: string[]; text: string }) => Prepared;
  approvalOf: (text: string, id: string) => Approval | undefined;
  RELEASES_FILE: string;
};
const releases = readFileSync(path.join(root, RELEASES_FILE), "utf8");
const sha256 = (b: string) => createHash("sha256").update(b).digest("hex");

const tmp = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "agent-approval-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const run = (script: string, args: string[], env: Record<string, string> = {}) =>
  new Promise<{ code: number; out: string }>((done) => {
    execFile(process.execPath, [path.join(root, "scripts", script), ...args], { env: { ...process.env, ...env } }, (err, stdout, stderr) =>
      done({ code: err ? Number(err.code) : 0, out: stdout + stderr }));
  });

const tool = (name: string, effect = "read", description = `Does ${name}`) => ({ name, description, params: { type: "object", properties: {} }, examples: [], effect });
const plants = () => ({ id: "plants", name: "Plants", askFirst: [] as string[], secretRefs: [], tools: [tool("plants.list"), tool("plants.guide"), tool("plants.save", "write_local")] });

/** A Cockpit with one made-up agent, and a remote whose main it follows. */
function cockpit() {
  const dir = tmp();
  const [work, origin] = [path.join(dir, "work"), path.join(dir, "origin.git")];
  const g = (...args: string[]) => execFileSync("git", ["-c", "user.name=FAKE", "-c", "user.email=fake@example.com", ...args], { cwd: work, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const put = (file: string, text: string) => { mkdirSync(path.dirname(path.join(work, file)), { recursive: true }); writeFileSync(path.join(work, file), text); };
  const files = ["agents/plants/agent-manifest.json", "agents/plants/index.mjs", "agents/plants/skill/SKILL.md", "agent-kit/index.mjs"];
  const pin = () => {
    const digest = `sha256:${sha256(files.map((f) => `${sha256(readFileSync(path.join(work, f), "utf8"))}  ${f}\n`).join(""))}`;
    // It throws when it runs, so a test that passes shows that nothing here is executed.
    put("agentCatalog.mjs", `throw Error("Cockpit code ran");\nexport const catalog = {\n  packages: [{\n    id: 'plants', path: 'agents/plants',\n    digest: '${digest}',\n    database: 'plants.sqlite', migrations: ['plants-v1'],\n  }],\n};\n`);
    return digest;
  };
  const manifest = (m: object) => put(files[0]!, JSON.stringify(m, null, 2) + "\n");
  const commit = () => { g("add", "-A"); g("commit", "-q", "--allow-empty", "-m", "work"); };
  const push = () => { commit(); g("push", "-q", "origin", "main"); };
  mkdirSync(work);
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  g("init", "-q", "-b", "main");
  g("remote", "add", "origin", origin);
  manifest(plants());
  put(files[1]!, 'throw Error("Cockpit code ran");\n');
  put(files[2]!, "Plants\n");
  put(files[3]!, 'throw Error("Cockpit code ran");\n');
  put("agents/specs/plants.json", JSON.stringify({ noQuestion: ["plants.list", "plants.guide"], hosts: ["plants.example.com"], storage: { holds: ["plants"] }, memory: { items: ["<b>House plants</b>"] } }));
  const digest = pin();
  push();
  return { work, g, put, pin, manifest, commit, push, digest, ask: (text = releases, noQuestion?: string[]) => prepare({ cockpit: work, agent: "plants", text, ...(noQuestion ? { noQuestion } : {}) }) };
}

describe("agent-release", () => {
  it("adds an entry for a new agent: digest and tools from Cockpit, no permission from the spec", () => {
    const c = cockpit();
    const r = c.ask();
    expect(approvalOf(r.text, "plants")).toEqual({ id: "plants", packageDigest: c.digest, tools: ["plants.list", "plants.guide", "plants.save"] });
    expect(r.asked).toEqual(["plants.list", "plants.guide"]);
    for (const id of ["diy", "zuzim"]) expect(approvalOf(r.text, id)).toEqual(approvalOf(releases, id));
    // Only one block was put in, and every line that was there stays.
    const at = r.text.indexOf(', {\n  id: "plants"');
    expect(r.text.slice(0, at) + r.text.slice(r.text.indexOf("\n}", at) + 2)).toBe(releases);
    expect(r.html).toContain("plants.example.com");
    expect(r.html).toContain("&lt;b&gt;House plants");
  });

  it("gives no question only to the named tools that read", () => {
    const c = cockpit();
    expect(approvalOf(c.ask(releases, ["plants.guide"]).text, "plants")?.readTools).toEqual(["plants.guide"]);
    expect(() => c.ask(releases, ["plants.save"])).toThrow("plants.save writes");
    expect(() => c.ask(releases, ["plants.other"])).toThrow("not a tool");
    expect(() => c.ask(releases, ["zuzim.news"])).toThrow("not a tool");
  });

  it("refuses a checkout that is dirty, or is not the merged main", () => {
    const c = cockpit();
    c.put("notes.txt", "x");
    expect(() => c.ask()).toThrow("local changes");
    c.commit();
    expect(() => c.ask()).toThrow("not at its origin/main");
    c.push();
    expect(c.ask().digest).toBe(c.digest);
    // Another pull request was merged, and this checkout has not heard of it.
    c.put("more.txt", "x");
    c.push();
    c.g("reset", "-q", "--hard", "HEAD~1");
    c.g("update-ref", "refs/remotes/origin/main", "HEAD");
    expect(() => c.ask()).toThrow("not at its origin/main");
  });

  it("refuses a changed byte, also when git was told not to look at the file", () => {
    const c = cockpit();
    c.put("agents/plants/skill/SKILL.md", "Plants.\n");
    expect(() => c.ask()).toThrow("local changes");
    c.push();
    expect(() => c.ask()).toThrow("catalog says");
    c.pin();
    c.push();
    const { digest } = c.ask();
    c.g("update-index", "--assume-unchanged", "agents/plants/skill/SKILL.md");
    c.put("agents/plants/skill/SKILL.md", "Hidden\n");
    expect(c.ask().digest).toBe(digest); // what was merged, not what lies on the disk
  });

  it("refuses an agent that needs a handler in the host, and a list it cannot read", () => {
    const c = cockpit();
    for (const change of [{ tools: [tool("plants.buy", "spend")] }, { askFirst: ["plants.list"] }, { tools: [tool("zuzim.news")] }, { id: "other" }, { tools: [tool("plants.list"), tool("plants.list")] }]) {
      c.manifest({ ...plants(), ...change });
      c.pin();
      c.push();
      expect(() => c.ask()).toThrow();
    }
    const d = cockpit();
    expect(() => d.ask(releases.replace('  id: "diy",', '  ...other,\n  id: "diy",'))).toThrow("not a plain entry");
    expect(() => prepare({ cockpit: d.work, agent: "ferns", text: releases })).toThrow("no plain file");
  });

  it("keeps a permission only while the tool is what it was, and every field it does not know", () => {
    const c = cockpit();
    const first = c.ask(releases, ["plants.list", "plants.guide"]).text
      .replace(/(id: "plants",\n)/, "$1  // a note\n  continuesProject: true,\n  hosts: [{ name: \"plants.example.com\" }],\n");
    expect(c.ask(first).changed).toBe(false);
    // The same package with one more permission is a change too, and the card shows it.
    expect(c.ask(c.ask().text, ["plants.list"]).html).toContain("לפני: כלום");

    c.manifest({ ...plants(), tools: [tool("plants.list"), tool("plants.guide", "read", "Reads another site"), tool("plants.save", "write_local"), tool("plants.new")] });
    const digest = c.pin();
    c.push();
    const second = c.ask(first);
    expect(second.dropped).toEqual(["plants.guide"]);
    expect(approvalOf(second.text, "plants")).toMatchObject({ packageDigest: digest, tools: ["plants.list", "plants.guide", "plants.save", "plants.new"], readTools: ["plants.list"] });
    expect(second.text).toContain('  // a note\n  continuesProject: true,\n  hosts: [{ name: "plants.example.com" }],\n');
    expect(second.html).toContain("לפני");
    expect(approvalOf(c.ask(first, ["plants.guide"]).text, "plants")?.readTools).toEqual(["plants.list", "plants.guide"]);

    // The tool turned into one that writes.
    c.manifest({ ...plants(), tools: [tool("plants.list", "write_local")] });
    c.pin();
    c.push();
    expect(approvalOf(c.ask(first).text, "plants")?.readTools).toEqual([]);
  });

  it("drops every permission when the approved version is not in Cockpit's history", () => {
    const c = cockpit();
    const text = c.ask(releases, ["plants.list"]).text.replace(c.digest, `sha256:${"0".repeat(64)}`);
    const r = c.ask(text);
    expect(r.dropped).toEqual(["plants.list"]);
    expect(r.html).toContain("הגרסה הקודמת לא נמצאה");
  });
});

const TOKEN = "FAKE-registry-token-not-real";
const ZUZIM = approvalOf(releases, "zuzim")!.packageDigest;
const CONFIG = `# made up
composer:
  enabled: true # on
  assets:
    maxSkills: 3
    allowlist:
      - id: installed.skill:diy
        digest: sha256:${"a".repeat(64)}
registry:
  cockpit:
    enabled: true
    baseUrl: BASE
    tokenPath: TOKEN
notes: "keep: me"
`;

/** A stand-in Cockpit and a config that points to it. */
async function box(o: { offered?: string; installed?: boolean | null; packaged?: string; token?: string; config?: (text: string) => string } = {}) {
  const dir = tmp();
  const state = { enabled: o.installed ?? null as boolean | null, packaged: o.packaged ?? ZUZIM, calls: [] as string[] };
  const server = createServer((req, res) => {
    state.calls.push(`${req.method} ${req.url}`);
    const answer = (code: number, body: unknown) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    if (req.url === "/api/installed-agents") return answer(200, [{ manifest: { id: "zuzim" }, digest: o.offered ?? ZUZIM, enabled: state.enabled }]);
    if (req.url === "/api/installed-agents/zuzim/install") { state.enabled = true; return answer(200, { enabled: true }); }
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return answer(401, { error: `not ${req.headers.authorization}` });
    const asset = (id: string, digest: string) => ({ id, digest: `sha256:${digest.repeat(64)}`, enabled: true, installedAgent: { packageDigest: state.packaged } });
    answer(200, { assets: state.enabled ? [asset("installed.skill:zuzim", "b"), asset("installed.zuzim.server", "c")] : [] });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  onTestFinished(() => { server.close(); });
  const folder = path.join(dir, "personal");
  mkdirSync(folder);
  const file = path.join(folder, "config.yaml");
  writeFileSync(path.join(dir, "token"), o.token ?? `${TOKEN}\n`);
  const text = (o.config ?? ((t: string) => t))(CONFIG.replace("BASE", `http://127.0.0.1:${(server.address() as AddressInfo).port}`).replace("TOKEN", path.join(dir, "token")));
  writeFileSync(file, text);
  chmodSync(file, 0o640);
  const enable = async (...args: string[]) => {
    const r = await run("agent-enable.mjs", ["--agent", "zuzim", ...args], { AGENT_PLANE_HOME: dir, AGENT_PLANE_WORKSPACE: "personal" });
    expect(r.out).not.toContain("FAKE-");
    return r;
  };
  return { state, text, enable, now: () => readFileSync(file, "utf8"), files: () => readdirSync(folder), folder, mode: (f: string) => statSync(path.join(folder, f)).mode & 0o777 };
}

describe("agent-enable", () => {
  it("only looks by default", async () => {
    const b = await box();
    const r = await b.enable();
    expect(r).toMatchObject({ code: 0, out: expect.stringContaining("Nothing was changed") });
    expect([b.now(), b.files(), b.state.calls.filter((c) => c.startsWith("POST"))]).toEqual([b.text, ["config.yaml"], []]);
  });

  it("installs, adds the two entries and leaves the rest, and a second run stops", async () => {
    const b = await box();
    const r = await b.enable("--apply");
    expect(r).toMatchObject({ code: 0, out: expect.stringContaining("restart the Plane") });
    const added = `      - id: installed.skill:zuzim\n        digest: sha256:${"b".repeat(64)}\n      - id: installed.zuzim.server\n        digest: sha256:${"c".repeat(64)}\n`;
    expect(b.now()).toBe(b.text.replace("registry:", `${added}registry:`));
    const copy = b.files().find((f) => f !== "config.yaml")!;
    expect(b.files()).toHaveLength(2);
    expect(readFileSync(path.join(b.folder, copy), "utf8")).toBe(b.text);
    expect([b.mode("config.yaml"), b.mode(copy)]).toEqual([0o640, 0o640]);

    const [after, calls] = [b.now(), b.state.calls.length];
    expect(await b.enable("--apply")).toMatchObject({ code: 1, out: expect.stringContaining("later stage") });
    expect([b.now(), b.files().length, b.state.calls.slice(calls)]).toEqual([after, 2, ["GET /api/installed-agents"]]);
  });

  it("makes the list when the config has none", async () => {
    const b = await box({ config: (t) => t.replace(/ {2}assets:[\s\S]*?(?=registry:)/, "") });
    expect((await b.enable("--apply")).code).toBe(0);
    const { composer, ...rest } = parse(b.now()) as { composer: { assets: { allowlist: { id: string }[] } } };
    expect(composer.assets.allowlist.map((e) => e.id)).toEqual(["installed.skill:zuzim", "installed.zuzim.server"]);
    expect(rest).toMatchObject({ notes: "keep: me" });
  });

  it.each<[string, string, Parameters<typeof box>[0]]>([
    ["another digest", "the approval is for", { offered: `sha256:${"1".repeat(64)}` }],
    ["an agent that is turned off", "turned off", { installed: false }],
    ["Composer off", "composer.enabled", { config: (t) => t.replace("enabled: true # on", "enabled: false") }],
    ["the Cockpit connection off", "registry.cockpit.enabled", { config: (t) => t.replace("enabled: true\n", "enabled: false\n") }],
    ["a Cockpit on another machine", "not on this machine", { config: (t) => t.replace("127.0.0.1", "cockpit.example.com") }],
    ["a token that Cockpit refuses", "with 401", { token: "FAKE-other-not-real" }],
    ["a token file of two lines", "one plain token", { token: "FAKE-a-not-real\nFAKE-b-not-real" }],
    ["entries that were left behind", "Take the entry out", { config: (t) => t.replace("skill:diy", "skill:zuzim") }],
    ["a broken config", "YAML error", { config: (t) => `${t}secret: "FAKE-value-not-real\n` }],
  ])("stops before any change on %s", async (_name, why, options) => {
    const b = await box(options);
    expect(await b.enable("--apply")).toMatchObject({ code: 1, out: expect.stringContaining(why) });
    expect([b.now(), b.files(), b.state.calls.filter((c) => c.startsWith("POST"))]).toEqual([b.text, ["config.yaml"], []]);
  });

  it("stops for an agent with no approval, before it asks Cockpit anything", async () => {
    const b = await box();
    const r = await run("agent-enable.mjs", ["--agent", "plants", "--apply"], { AGENT_PLANE_HOME: path.dirname(b.folder) });
    expect(r).toMatchObject({ code: 1, out: expect.stringContaining("no approval for plants") });
    expect(b.state.calls).toEqual([]);
  });

  it("says what is left when the registry has another package, and finishes on the next run", async () => {
    const b = await box({ packaged: `sha256:${"2".repeat(64)}` });
    expect(await b.enable("--apply")).toMatchObject({ code: 1, out: expect.stringContaining("config.yaml was not changed") });
    expect([b.now(), b.files()]).toEqual([b.text, ["config.yaml"]]);
    b.state.packaged = ZUZIM;
    expect((await b.enable("--apply")).code).toBe(0);
    expect(b.state.calls.filter((c) => c.startsWith("POST"))).toHaveLength(1);
  });
});
