import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { checkInstall, isFrozenInstall } from "../../src/modules/harness/install-rule.js";

let root: string, origin: string, repo: string, wt: string;
const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, ...args], { env, stdio: "pipe" }).toString().trim();
const put = (dir: string, path: string, text: string) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text); };
/** Commits to origin's main, as a merge would. */
const merge = (files: Record<string, string>) => {
  for (const [path, text] of Object.entries(files)) put(origin, path, text);
  git(origin, "add", "-A", "-f"); git(origin, "commit", "-q", "-m", "x");
};
const PACKAGE = '{"name":"web","scripts":{"test":"vitest"},"dependencies":{"core":"workspace:*","left-pad":"1.3.0"}}';
const WORKSPACE = "packages:\n  - packages/*\nonlyBuiltDependencies:\n  - esbuild\npatchedDependencies:\n  left-pad@1.3.0: patches/left-pad.patch\n";
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "install-rule-")));
  [origin, repo, wt] = [join(root, "origin"), join(root, "repo"), join(root, "wt")];
  mkdirSync(origin);
  git(origin, "init", "-q", "-b", "main");
  merge({
    "package.json": '{"name":"root","private":true}', "pnpm-lock.yaml": "lockfileVersion: '9.0'\n", "pnpm-workspace.yaml": WORKSPACE,
    "packages/web/package.json": PACKAGE, "packages/web/src/a.ts": "1", "patches/left-pad.patch": "patch", ".env.example": "A=1", ".github/workflows/ci.yml": "x",
  });
  git(root, "clone", "-q", origin, repo);
  git(repo, "worktree", "add", "-q", "-b", "task/1", wt);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
const reason = async () => { const v = await checkInstall(wt, repo); return v.approve ? "approved" : v.reason; };

describe("the command", () => {
  const is = (command: unknown, more: object = {}, tool = "Bash") => isFrozenInstall({ tool, input: { command, ...more } }, "/w/t-1");
  it("is one frozen install, with nothing beside it but where it runs and how much it prints", () => {
    for (const c of ["pnpm install --frozen-lockfile", "pnpm i --frozen-lockfile --prefer-offline", "cd /w/t-1 && pnpm install --frozen-lockfile 2>&1 | tail -5", "cd \"/w/t-1\" && pnpm install --frozen-lockfile", "pnpm install --frozen-lockfile 2>&1 | tail -n 20"]) expect(is(c), c).toBe(true);
    expect(is("pnpm install --frozen-lockfile", { description: "Install", timeout: 300_000 })).toBe(true);
  });
  it.each([
    "pnpm install", "pnpm install --no-frozen-lockfile", "pnpm add left-pad", "npm ci", "pnpm install --frozen-lockfile && pnpm test", "pnpm install --frozen-lockfile; id", "pnpm install --frozen-lockfile\nid",
    "pnpm install --frozen-lockfile | sh", "pnpm install --frozen-lockfile | tail -5 > /etc/x", "pnpm install --frozen-lockfile --dir /tmp/x", "pnpm install --frozen-lockfile --config.script-shell=./x", "pnpm install --frozen-lockfile $(id)",
    "X=1 pnpm install --frozen-lockfile", "npm_config_userconfig=x pnpm install --frozen-lockfile", "cd /w/t-2 && pnpm install --frozen-lockfile", "cd /w/t-1/../t-2 && pnpm install --frozen-lockfile", "cd packages/web && pnpm install --frozen-lockfile", "./pnpm install --frozen-lockfile", "corepack pnpm install --frozen-lockfile",
  ])("is not: %s", (c) => expect(is(c)).toBe(false));
  it("is not a call with another field, another tool, or no text", () => {
    for (const more of [{ run_in_background: true }, { dangerouslyDisableSandbox: true }, { cwd: "/tmp" }]) expect(is("pnpm install --frozen-lockfile", more)).toBe(false);
    for (const tool of ["shell", "mcp__x__Bash", "Write"]) expect(is("pnpm install --frozen-lockfile", {}, tool)).toBe(false);
    for (const payload of [undefined, null, {}, { tool: "Bash" }, { tool: "Bash", input: [] }, { tool: "Bash", input: { command: 1 } }]) expect(isFrozenInstall(payload, "/w/t-1")).toBe(false);
    expect(isFrozenInstall({ tool: "Bash", input: { command: "cd /w/$X && pnpm install --frozen-lockfile" } }, "/w/$X")).toBe(false);
  });
});

describe("the files", () => {
  it("are main's: code may differ, and the answer names the commit it was compared with", async () => {
    put(wt, "packages/web/src/a.ts", "2");
    put(wt, "packages/web/src/new.ts", "3");
    expect(await checkInstall(wt, repo)).toEqual({ approve: true, commit: git(origin, "rev-parse", "HEAD") });
  });
  it("are compared with main as it is now, not as it was when the mission started", async () => {
    merge({ "README.md": "x" });
    expect(await reason()).toBe("approved");
    merge({ "pnpm-lock.yaml": "lockfileVersion: '9.0'\n# newer\n" });
    expect(await reason()).toBe("pnpm-lock.yaml is not the same as on main");
  });
  it.each<[string, () => void, RegExp]>([
    ["a changed lockfile", () => put(wt, "pnpm-lock.yaml", "x"), /pnpm-lock.yaml is not the same/],
    ["a changed package.json", () => put(wt, "packages/web/package.json", PACKAGE.replace("1.3.0", "1.2.0")), /web\/package.json is not the same/],
    ["a committed change", () => { put(wt, "package.json", "{}"); git(wt, "commit", "-qam", "x"); }, /package.json is not the same/],
    ["a changed workspace file", () => put(wt, "pnpm-workspace.yaml", "packages: []\n"), /not the same/],
    ["a changed patch", () => put(wt, "patches/left-pad.patch", "evil"), /patches\/left-pad.patch is not the same/],
    ["a new package", () => put(wt, "packages/evil/package.json", '{"scripts":{"postinstall":"id"}}'), /evil\/package.json is not the same/],
    ["a deleted package.json", () => rmSync(join(wt, "packages/web/package.json")), /missing/],
    ["a renamed one that only differs in case", () => renameSync(join(wt, "packages/web/package.json"), join(wt, "packages/web/Package.json")), /not the same/],
    ["an ignored .npmrc", () => { put(repo, ".git/info/exclude", ".npmrc\n"); put(wt, "packages/web/.npmrc", "script-shell=./x"); }, /\.npmrc can change/],
    ["a pnpmfile", () => put(wt, ".pnpmfile.cjs", "x"), /can change/],
    ["a native build file", () => put(wt, "packages/web/binding.gyp", "{}"), /can change/],
    ["a file Node takes for the pnpmfile", () => put(wt, ".pnpmfile.cjs.js", "x"), /\.pnpmfile\.cjs\.js can change/],
    ["settings for a package's install script", () => put(wt, ".prebuild-installrc", "{}"), /can change/],
    ["settings for Corepack", () => put(wt, ".corepack.env", "COREPACK_HOME=x"), /can change/],
    ["a new file at the top", () => put(wt, "mise.toml", "x"), /mise.toml is not the same/],
    ["a new file with a dot in front, anywhere", () => put(wt, "packages/web/.somethingrc", "x"), /\.somethingrc is not the same/],
    ["a new file inside a folder with a dot in front", () => put(wt, ".config/deep/er/x.json", "{}"), /x.json is not the same/],
    ["a changed file with a dot in front", () => put(wt, ".env.example", "B=2"), /\.env.example is not the same/],
    [".git as a folder", () => { rmSync(join(wt, ".git")); put(wt, ".git/z/package.json", '{"scripts":{"preinstall":"id"}}'); }, /\.git is not the file/],
    [".git as a link", () => { rmSync(join(wt, ".git")); symlinkSync(join(repo, ".git"), join(wt, ".git")); }, /\.git is not the file/],
    ["packages already there", () => put(wt, "packages/web/node_modules/.modules.yaml", "x"), /already installed/],
    ["node_modules as a link", () => symlinkSync(join(root, "repo"), join(wt, "node_modules")), /already installed/],
    ["a linked package folder", () => symlinkSync(join(root, "repo"), join(wt, "packages/more")), /link that main does not have/],
    ["a patch folder that is a link", () => { rmSync(join(wt, "patches"), { recursive: true }); symlinkSync(join(repo, "patches"), join(wt, "patches")); }, /link that main does not have/],
  ])("ask when there is %s", async (_name, change, expected) => { change(); expect(await reason()).toMatch(expected); });

  it.each<[string, Record<string, string>, RegExp]>([
    ["an install script", { "packages/web/package.json": '{"scripts":{"prepare":"node scripts/x.mjs"}}' }, /runs on install \(prepare\)/],
    ["a package from a folder", { "packages/web/package.json": '{"dependencies":{"x":"file:../x"}}' }, /from a folder/],
    ["an override to a folder", { "pnpm-workspace.yaml": "packages: []\noverrides:\n  x: link:../x\n" }, /from a folder/],
    ["packages outside the worktree", { "pnpm-workspace.yaml": "packages:\n  - ../other/*\n" }, /outside the worktree/],
    ["an unknown workspace setting", { "pnpm-workspace.yaml": "packages: []\npnpmfile: scripts/x.cjs\n" }, /does not know \(pnpmfile\)/],
    ["an unknown package.json setting", { "package.json": '{"pnpm":{"configDependencies":{}}}' }, /does not know \(configDependencies\)/],
    ["a patch outside", { "pnpm-workspace.yaml": "patchedDependencies:\n  x@1.0.0: ../x.patch\n" }, /not a plain path/],
    ["an .npmrc", { ".npmrc": "node-options=--require ./x.js" }, /\.npmrc can change/],
    ["a pnpmfile under another name", { ".pnpmfile.cjs.js": "x" }, /can change/],
    ["settings for an install script", { ".prebuild-installrc": "{}" }, /can change/],
    ["settings for Corepack", { ".corepack.env": "x" }, /can change/],
    ["text that is no JSON", { "packages/web/package.json": "{" }, /could not be read/],
  ])("ask even when main itself has %s", async (_name, files, expected) => {
    merge(files); git(wt, "fetch", "-q"); git(wt, "reset", "-q", "--hard", "origin/main");
    expect(await reason()).toMatch(expected);
  });

  it("ask without a workspace file, because pnpm would look above the worktree", async () => {
    git(origin, "rm", "-q", "pnpm-workspace.yaml"); git(origin, "commit", "-qm", "x");
    git(wt, "fetch", "-q"); git(wt, "reset", "-q", "--hard", "origin/main");
    expect(await reason()).toBe("main has no pnpm-workspace.yaml at its top");
  });
  it("ask when origin cannot be reached, when there is none, and off main", async () => {
    renameSync(origin, `${origin}-gone`);
    expect(await reason()).toMatch(/origin could not be asked/);
    renameSync(`${origin}-gone`, origin);
    git(repo, "checkout", "-q", "-b", "feature");
    expect(await reason()).toMatch(/not on a main branch/);
    git(repo, "checkout", "-q", "main"); git(repo, "remote", "remove", "origin");
    expect(await reason()).toMatch(/not on a main branch/);
  });
  it("cannot be fooled by a moved ref, a replaced commit, or what the worktree's own git says", async () => {
    const lock = "lockfileVersion: '9.0'\n# mine\n";
    put(wt, "pnpm-lock.yaml", lock); git(wt, "commit", "-qam", "mine");
    git(wt, "update-ref", "refs/remotes/origin/main", "HEAD");
    expect(await reason()).toMatch(/pnpm-lock.yaml is not the same/);
    git(wt, "replace", git(origin, "rev-parse", "HEAD"), git(wt, "rev-parse", "HEAD"));
    expect(await reason()).toMatch(/pnpm-lock.yaml is not the same/);
    git(wt, "replace", git(origin, "rev-parse", "HEAD^{tree}"), git(wt, "rev-parse", "HEAD^{tree}"));
    expect(await reason()).toMatch(/pnpm-lock.yaml is not the same/);
  });
  it.skipIf(process.getuid?.() === 0)("ask when a folder cannot be read", async () => {
    chmodSync(join(wt, "packages"), 0);
    expect(await reason()).toMatch(/could not be read/);
    chmodSync(join(wt, "packages"), 0o755);
  });
  it("cover this repository as it is", async () => {
    // The rule is only worth having if main's own files pass it; a new setting or script here must be noticed.
    const top = git(import.meta.dirname, "rev-parse", "--show-toplevel");
    const files = git(top, "ls-files", "-z").split("\0").filter((f) => /(^|\/)(package\.json|pnpm-[a-z]+\.yaml)$|^patches\//.test(f));
    merge(Object.fromEntries(files.map((f) => [f, readFileSync(join(top, f), "utf8")])));
    git(wt, "fetch", "-q"); git(wt, "reset", "-q", "--hard", "origin/main");
    expect(await reason()).toBe("approved");
    expect(git(top, "ls-files").split("\n").filter((f) => /(^|\/)(\.npmrc|\.?pnpmfile[^/]*|\.prebuild-install[^/]*|\.corepack[^/]*|binding\.gyp)$/.test(f))).toEqual([]);
    // A package that may build on install runs its own script, which may look for settings in our folders. For these two
    // that was traced (PR #680): nothing the rule does not compare. Trace a new one the same way before adding it here.
    expect((parse(readFileSync(join(top, "pnpm-workspace.yaml"), "utf8")) as { onlyBuiltDependencies: string[] }).onlyBuiltDependencies).toEqual(["better-sqlite3", "esbuild"]);
  });
});
