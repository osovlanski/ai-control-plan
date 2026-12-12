import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  GIT_REEMIT_ENV,
  READ_ONLY_PASS_SPEC_VERSION,
  READ_ONLY_SPECS,
  classifyReadOnly,
  reemitReadOnly,
  toolGateFloorHits,
  type ReadOnlyReason,
} from "../src/index.js";

const verdict = (c: string) => classifyReadOnly(c).verdict;
const reason = (c: string): ReadOnlyReason | undefined => {
  const r = classifyReadOnly(c);
  return r.verdict === "not-read-only" ? r.reason : undefined;
};
const paths = (c: string): string[] => {
  const r = classifyReadOnly(c);
  if (r.verdict !== "read-only") throw new Error(`not read-only: ${c} (${r.reason})`);
  return r.paths;
};

describe("read-only pass: v1 shapes that pass", () => {
  const pass = [
    "git status",
    "git status -sb",
    "git status --short --branch",
    "git status --porcelain=v2",
    "git status -uno",
    "git status -- src",
    "git diff",
    "git diff --stat",
    "git diff --cached",
    "git diff -U3 main",
    "git diff main..feature/x -- src/a.ts",
    "git log --oneline -n 20",
    "git log --oneline -20",
    "git log --format='%h %s' --max-count=5",
    "git log --pretty=oneline main",
    "git log -p -- src/a.ts",
    "git show HEAD",
    "git show --stat HEAD~1",
    "git show HEAD:src/a.ts",
    "git branch",
    "git branch -a -v",
    "git branch --show-current",
    "git branch --contains main",
    "git rev-parse --abbrev-ref HEAD",
    "git rev-parse --show-toplevel",
    "git merge-base HEAD main",
    "git describe --tags --always",
    "git ls-files",
    "git ls-files -m --exclude-standard",
    "git ls-tree -r --name-only HEAD",
    "git blame -L 10,20 src/a.ts",
    "git stash list",
    "git worktree list",
    "git remote -v",
    "git tag -l",
    "git config --get user.email",
    "cat src/a.ts",
    "cat -n README.md package.json",
    "head -n 40 src/a.ts",
    "head -20 src/a.ts",
    "tail -n +5 src/a.ts",
    "wc -l src/a.ts",
    "ls",
    "ls -la src",
    "stat package.json",
    "file docs/x.png",
    "grep -n 'TODO' src/a.ts",
    "grep -rn \"needle\" src",
    "grep -rn --include='*.ts' foo src",
    "grep -e foo -e bar src/a.ts",
    "rg -n foo",
    "rg -n -g '*.ts' 'approval\\.requested' apps",
    "rg --files",
    "find . -name '*.ts' -type f",
    "find src -maxdepth 2 -type d",
    "find -name '*.md'",
    "sed -n '10,40p' src/a.ts",
    "sort -n data.txt",
    "uniq -c data.txt",
    "cut -d , -f 1,2 data.csv",
    "tr a-z A-Z",
    "diff -u a.txt b.txt",
    "sha256sum package.json",
    "jq -r .name package.json",
    "pwd",
    "echo hello",
    "git log --oneline | head -20",
    "git status && git diff --stat",
    "git diff --stat; git status",
    "grep -c foo src/a.ts || true",
    "ls src 2>/dev/null",
    "git log --oneline 2>&1 | head -5",
    "git status;",
  ];
  for (const c of pass) {
    it(c, () => {
      const r = classifyReadOnly(c);
      expect(r.verdict, r.verdict === "not-read-only" ? r.reason : "").toBe("read-only");
    });
  }
});

describe("read-only pass: writes, executions and escapes are rejected", () => {
  const cases: Array<[string, ReadOnlyReason]> = [
    // The incident and its relatives.
    ["git reset --hard", "unknown-subcommand"],
    ["git checkout .", "unknown-subcommand"],
    ["git clean -fd", "unknown-subcommand"],
    ["git commit -m x", "unknown-subcommand"],
    ["git add .", "unknown-subcommand"],
    ["git stash", "unknown-subcommand"],
    ["git stash drop", "unknown-subcommand"],
    ["git fetch", "unknown-subcommand"],
    ["git remote show origin", "positional-count"],
    ["git remote add x y", "positional-count"],
    ["git branch new-branch", "positional-count"],
    ["git branch -D x", "unknown-flag"],
    ["git tag v1", "positional-count"],
    ["git config user.email x", "missing-required-flag"],
    ["git config --get remote.origin.url", "bad-value"],
    // T1: writes disguised as reads.
    ["git diff --output=x", "unknown-flag"],
    ["sort -o out.txt in.txt", "unknown-flag"],
    ["sort --output=out in", "unknown-flag"],
    ["uniq a.txt b.txt", "positional-count"],
    ["sed -i 's/a/b/' f", "unknown-flag"],
    ["sed -n '1p;w out' f", "bad-value"],
    ["find . -delete", "unknown-flag"],
    ["find . -fprint out", "unknown-flag"],
    ["tail -f log.txt", "unknown-flag"],
    // T2: code execution through a read tool.
    ["find . -exec rm {} ;", "metachar"],
    ["find . -execdir id", "unknown-flag"],
    ["rg --pre ./x foo", "unknown-flag"],
    ["git grep -O foo", "unknown-subcommand"],
    ["sort --compress-program=sh f", "unknown-flag"],
    ["awk '{print}' f", "unknown-program"],
    ["sed -n '1e id' f", "bad-value"],
    ["jq -n '$ENV'", "bad-value"],
    ["jq -n env", "bad-value"],
    // T3: git global options and config.
    ["git -c core.fsmonitor=x status", "unknown-subcommand"],
    ["git -C /tmp status", "unknown-subcommand"],
    ["git --no-pager log", "unknown-subcommand"],
    ["git diff --ext-diff", "unknown-flag"],
    ["git diff --textconv", "unknown-flag"],
    ["git diff --no-index a b", "unknown-flag"],
    // T4: shell features.
    ["cat $(echo x)", "expansion"],
    ["cat `id`", "expansion"],
    ["cat \"$HOME/x\"", "expansion"],
    ["echo $PATH", "expansion"],
    ["cat <(id)", "redirect"],
    ["GIT_DIR=/x git status", "unknown-program"],
    ["env git status", "unknown-program"],
    ["bash -c 'git status'", "unknown-program"],
    ["eval git status", "unknown-program"],
    ["cat {a,b}", "metachar"],
    ["cat *.ts", "metachar"],
    ["cat a?", "metachar"],
    ["(git status)", "metachar"],
    ["git status &", "metachar"],
    ["git status # comment", "metachar"],
    ["cat a\\ b", "metachar"],
    ["echo $'\\x41'", "expansion"],
    ["cat 'unterminated", "unbalanced-quote"],
    ["echo \"a!b\"", "expansion"],
    ["git status |& cat", "metachar"],
    ["git status ;; ls", "metachar"],
    ["git status\nrm -rf x", "non-ascii"],
    ["cat café", "non-ascii"],
    ["cat a\u001b[2J", "non-ascii"],
    ["'git' status", "unknown-program"],
    ["/usr/bin/git status", "unknown-program"],
    ["./git status", "unknown-program"],
    // Redirects other than the two stderr forms.
    ["git log > out.txt", "redirect"],
    ["git log >> out.txt", "redirect"],
    ["cat < secret", "redirect"],
    ["git log 2>err.txt", "redirect"],
    ["cat <<EOF", "redirect"],
    // T5: path escapes.
    ["cat ../x", "path-shape"],
    ["cat src/../../x", "path-shape"],
    ["cat /etc/passwd", "path-shape"],
    ["cat ~/.ssh/id_rsa", "expansion"],
    ["ls .git", "path-shape"],
    ["cat .git/config", "path-shape"],
    ["find / -name x", "path-shape"],
    ["grep -r foo /", "path-shape"],
    ["git diff -- ../x", "path-shape"],
    ["git log ../../etc", "positional-count"],
    ["find . -newer /etc/passwd", "bad-value"],
    ["grep --include=../x foo src", "bad-value"],
    // T8: network.
    ["curl https://example.com", "unknown-program"],
    ["git ls-remote origin", "unknown-subcommand"],
    // Package scripts run repository code: not read-only (proposal S5).
    ["pnpm test", "unknown-program"],
    ["npm run lint", "unknown-program"],
    // Structure.
    ["", "empty"],
    ["   ", "empty"],
    ["git status &&", "empty-stage"],
    ["| cat", "empty-stage"],
    ["x".repeat(2049), "too-long"],
  ];
  for (const [c, r] of cases) {
    it(`${JSON.stringify(c).slice(0, 60)} -> ${r}`, () => {
      expect(reason(c)).toBe(r);
    });
  }

  it("more than 8 commands is rejected", () => {
    expect(reason(Array(9).fill("pwd").join(" && "))).toBe("too-many-commands");
    expect(verdict(Array(8).fill("pwd").join(" && "))).toBe("read-only");
  });

  it("every element of a list must pass", () => {
    expect(reason("git status && git reset --hard")).toBe("unknown-subcommand");
    expect(reason("git log | sh")).toBe("unknown-program");
    expect(reason("cat a.ts | tee b.ts")).toBe("unknown-program");
  });
});

describe("read-only pass: path arguments are reported for the caller's realpath check", () => {
  it("collects positionals, flag values and post-`--` paths", () => {
    expect(paths("cat a.ts b/c.ts")).toEqual(["a.ts", "b/c.ts"]);
    expect(paths("git diff main -- src/a.ts")).toEqual(["src/a.ts"]);
    expect(paths("find src -newer pkg.json -name '*.ts'")).toEqual(["pkg.json", "src"]);
    expect(paths("grep -n foo src lib")).toEqual(["src", "lib"]);
    expect(paths("grep -e foo src")).toEqual(["src"]);
    expect(paths("sed -n '1,5p' a.ts")).toEqual(["a.ts"]);
  });

  it("find with no start point searches the cwd, which is reported", () => {
    expect(paths("find -name '*.md'")).toEqual(["."]);
  });

  it("a pattern is never treated as a path", () => {
    expect(paths("grep -n '../../etc' src")).toEqual(["src"]);
  });
});

describe("read-only pass: re-emit", () => {
  const WT = "/var/lib/aos/worktrees/AG-1";
  const emit = (c: string) => {
    const r = classifyReadOnly(c);
    if (r.verdict !== "read-only") throw new Error(r.reason);
    return reemitReadOnly(r, WT);
  };

  it("anchors to the worktree, uses absolute binaries and single-quotes every word", () => {
    expect(emit("cat -n 'a b.ts'")).toBe(`cd -- '${WT}' && { '/usr/bin/cat' '-n' 'a b.ts'; }`);
  });

  it("keeps the joiners and the admitted stderr redirect", () => {
    expect(emit("ls src 2>/dev/null | head -5 && pwd")).toBe(
      `cd -- '${WT}' && { '/usr/bin/ls' 'src' 2>/dev/null | '/usr/bin/head' '-5' && '/usr/bin/pwd'; }`,
    );
  });

  it("runs git with a neutral environment and its diff-safety flags after the subcommand", () => {
    const line = emit("git diff --stat main");
    expect(line).toContain("'/usr/bin/env' '-u' 'GIT_DIR'");
    expect(line).toContain("'-u' 'GIT_CONFIG_PARAMETERS'");
    expect(line).toContain("'GIT_PAGER=cat' 'GIT_OPTIONAL_LOCKS=0'");
    expect(line).toContain("'/usr/bin/git' 'diff' '--no-ext-diff' '--no-textconv' '--stat' 'main'");
  });

  it("escapes a single quote inside a word", () => {
    expect(emit(`grep -n "it's" a.ts`)).toContain(`'it'\\''s'`);
  });

  it("drops a trailing `;`", () => {
    expect(emit("git status;")).toBe(`cd -- '${WT}' && { '/usr/bin/env' '-u' 'GIT_DIR' '-u' 'GIT_WORK_TREE' '-u' 'GIT_INDEX_FILE' '-u' 'GIT_EXTERNAL_DIFF' '-u' 'GIT_CONFIG_PARAMETERS' '-u' 'GIT_CONFIG_COUNT' '-u' 'GIT_CONFIG_GLOBAL' 'GIT_PAGER=cat' 'GIT_OPTIONAL_LOCKS=0' '/usr/bin/git' 'status'; }`);
  });
});

describe("read-only pass: invariants", () => {
  it("names a spec version", () => {
    expect(classifyReadOnly("git status").specVersion).toBe(READ_ONLY_PASS_SPEC_VERSION);
    expect(classifyReadOnly("rm -rf /").specVersion).toBe(READ_ONLY_PASS_SPEC_VERSION);
  });

  it("every spec binary is absolute under /usr/bin and every id is unique", () => {
    const ids = READ_ONLY_SPECS.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const s of READ_ONLY_SPECS) expect(s.binary).toMatch(/^\/usr\/bin\/[a-z0-9]+$/);
  });

  it("no spec admits an output, exec or follow flag", () => {
    const forbidden = ["-o", "--output", "-i", "-exec", "-execdir", "-ok", "-delete", "-fprint", "--pre", "-L", "--follow", "-f", "-F", "--ext-diff", "--textconv", "-O", "--open-files-in-pager", "--compress-program", "-T"];
    for (const s of READ_ONLY_SPECS) {
      for (const f of forbidden) {
        // grep/rg `-F` is fixed-strings and stat `-L` is a lstat switch, both read-only.
        if (f === "-F" && ["grep", "egrep", "fgrep", "rg", "ls"].includes(s.program)) continue;
        if (f === "-L" && ["stat", "grep", "egrep", "fgrep", "git"].includes(s.program)) continue;
        // `-i` is in-place only for sed; elsewhere it ignores case.
        if (f === "-i" && s.program !== "sed") continue;
        // `sort -f` folds case and `cut -f` selects fields; neither follows anything.
        if (f === "-f" && ["sort", "cut"].includes(s.program)) continue;
        // `git ls-files -o` lists untracked files; it is not an output flag.
        if (f === "-o" && ["git-ls-files", "grep", "egrep", "fgrep"].includes(s.id)) continue;
        expect(Object.hasOwn(s.flags, f), `${s.id} admits ${f}`).toBe(false);
      }
    }
  });

  it("a read-only verdict never coexists with a floor that is not about paths (the floors run first anyway)", () => {
    // The pass is consulted only after the floors. This pins that the v1 table does not admit a
    // shape the floors consider destructive, so the two lists cannot disagree on the dangerous side.
    const sample = [
      "git status", "git diff --stat", "git log --oneline -n 5", "cat a.ts", "grep -rn foo src", "find . -name '*.ts'",
      "sed -n '1,5p' a.ts", "sort a | uniq -c", "git branch -a", "git tag -l", "git stash list", "jq -r .x a.json",
    ];
    for (const c of sample) {
      expect(verdict(c)).toBe("read-only");
      expect(toolGateFloorHits({ toolName: "Bash", commandText: c, worktreePath: "/wt/AG-1" })).toEqual([]);
    }
  });

  it("classifies hostile input in linear time", () => {
    const hostile = ["'".repeat(2_000), "a".repeat(2_048), "-".repeat(2_048), "git log " + "-n 1 ".repeat(400), "| ".repeat(1_000), "\"".repeat(2_000)];
    for (const h of hostile) {
      const t0 = performance.now();
      for (let i = 0; i < 50; i += 1) classifyReadOnly(h);
      expect(performance.now() - t0).toBeLessThan(250);
    }
  });

  it("never throws", () => {
    const odd = ["\u0000", "git", "git stash", "--", "-", "find", "find -name", "grep", "grep -e", "head -n", "sed -n", "git config --get", "git show :", "git show HEAD:", "git log --format=", "cut -d"];
    for (const c of odd) expect(() => classifyReadOnly(c)).not.toThrow();
  });
});

describe("read-only pass: argv differential against real bash", () => {
  // Bash runs each re-emitted line with every absolute program swapped for an argv dumper. The
  // argv bash produces must equal the argv the classifier holds, word for word (proposal T12).
  const corpus = [
    "git status -sb",
    "git diff --stat main..feature/x -- 'src/a b.ts'",
    "git log --format='%h %s (%an)' -n 3",
    `grep -rn "it's here" src`,
    "grep -e '-x' -e 'a;b' src",
    "cut -d , -f 1,2 data.csv",
    "tr 'a-z' 'A-Z'",
    "echo 'a  b' \"c|d\" e&&pwd",
    "git show 'HEAD:src/a.ts' && git branch --show-current",
    "ls src 2>/dev/null; pwd",
    "rg -n -g '*.ts' 'approval\\.requested' apps",
    "find . -name '*.ts' -type f -print0",
    "jq -r '.scripts | keys[]' package.json",
  ];

  it("bash sees exactly the classified argv", () => {
    const dir = mkdtempSync(join(tmpdir(), "ro-diff-"));
    const wt = join(dir, "wt");
    mkdirSync(wt);
    const out = join(dir, "out");
    mkdirSync(out);
    const dumper = join(dir, "dump");
    writeFileSync(dumper, `#!/bin/bash\nprintf '%s\\0' "$@" > "${out}/$$-$RANDOM"\n`, { mode: 0o755 });
    const toTokens = (words: string[]) => words.flatMap((w) => (/^\/usr\/bin\/[a-z0-9]+$/.test(w) ? [dumper, w.slice("/usr/bin/".length)] : [w]));
    try {
      for (const c of corpus) {
        const r = classifyReadOnly(c);
        if (r.verdict !== "read-only") throw new Error(`${c}: ${r.reason}`);
        const expected = r.commands
          .map((cmd) => {
            const sub = cmd.git ? (READ_ONLY_SPECS.find((s) => s.id === cmd.specId)?.sub ?? []) : [];
            const env = cmd.git ? ["/usr/bin/env", ...GIT_REEMIT_ENV.unset.flatMap((v) => ["-u", v]), ...Object.entries(GIT_REEMIT_ENV.set).map(([k, v]) => `${k}=${v}`)] : [];
            return JSON.stringify(toTokens([...env, cmd.binary, ...sub, ...cmd.addFlags, ...cmd.args.slice(sub.length)]).slice(1));
          })
          .sort();
        const line = reemitReadOnly(r, wt).replace(/'(\/usr\/bin\/[a-z0-9]+)'/g, (_m, bin: string) => `'${dumper}' '${bin.slice("/usr/bin/".length)}'`);
        for (const f of readdirSync(out)) rmSync(join(out, f));
        const res = spawnSync("bash", ["--noprofile", "--norc", "-c", line], { encoding: "utf8", env: { PATH: "/usr/bin:/bin" } });
        expect(res.status, `${c}\n${line}\n${res.stderr}`).toBe(0);
        const seen = readdirSync(out)
          .map((f) => JSON.stringify(readFileSync(join(out, f), "utf8").split("\0").slice(0, -1)))
          .sort();
        expect(seen, c).toEqual(expected);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
