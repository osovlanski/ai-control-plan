// The card of a pull request (scripts/pr-card.mjs), and its place in the message before an unattended deploy
// (setup/aos-deploy). Driven as processes against throwaway repositories, as the other deploy tests are.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, onTestFinished } from "vitest";
import { box, liveBox, prs } from "./helpers/aos-deploy-box.js";

const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../scripts/pr-card.mjs");
const { contentOf, sentenceProblem } = (await import(script)) as {
  contentOf: (repo: string, base: string, head: string) => { content: string };
  sentenceProblem: (value: unknown) => string | null;
};
const TEXT = { changed: "הוספנו כרטיס קצר לכל שינוי.", feel: "ההודעה בטלפון ברורה יותר.", risk: "ההודעה עלולה להגיע בלי תמונה." };
const PNG = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from("FAKE")]);
const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");

type Box = ReturnType<typeof box>;
const work = (b: Box) => path.join(b.dir, "work");
const put = (b: Box, file: string, data: string | Buffer) => {
  mkdirSync(path.dirname(path.join(work(b), file)), { recursive: true });
  writeFileSync(path.join(work(b), file), data);
};
const commit = (b: Box, message: string) => { b.g(work(b), "add", "-A"); b.g(work(b), "commit", "-q", "-m", message); };
/** Commits a card for what the branch holds now, as pr-card-make does. */
const card = (b: Box, more: Record<string, unknown> = {}) => {
  const { content } = contentOf(work(b), "main", "HEAD");
  put(b, "docs/pr-cards/x.json", JSON.stringify({ ...TEXT, content, png: sha256(PNG), ...more }));
  put(b, "docs/pr-cards/x.png", PNG);
  commit(b, "card");
};
const branch = (b: Box, name = "claude/card") => { b.g(work(b), "checkout", "-q", "-b", name); put(b, "a.txt", `${name}\n`); commit(b, "work"); };
const check = (b: Box) => { const r = spawnSync("node", [script, "check", "--repo", work(b), "--base", "main", "--github", "o/r"], { encoding: "utf8" }); return { code: r.status, out: r.stdout + r.stderr }; };

describe("pr-card check", () => {
  it("passes on the content it was written for, and a later change makes it out of date", () => {
    const b = box();
    branch(b);
    expect(check(b)).toMatchObject({ code: 3, out: expect.stringContaining("missing") });
    card(b);
    const ok = check(b);
    expect(ok.code).toBe(0);
    expect(ok.out).toContain(`https://raw.githubusercontent.com/o/r/${b.g(work(b), "rev-parse", "HEAD")}/docs/pr-cards/x.png`);
    put(b, "a.txt", "changed after the card\n"); commit(b, "one more");
    expect(check(b)).toMatchObject({ code: 3, out: expect.stringContaining("stale") });
    card(b);
    expect(check(b).code).toBe(0);
  });

  it("merging main keeps the card, unless the merge changed what the pull request itself does", () => {
    const b = box();
    branch(b);
    card(b);
    const onMain = (file: string) => { b.g(work(b), "checkout", "-q", "main"); put(b, file, "main\n"); commit(b, file); b.g(work(b), "checkout", "-q", "claude/card"); };
    onMain("other.txt");
    b.g(work(b), "merge", "-q", "--no-edit", "main");
    expect(check(b).code).toBe(0);
    // Both add a section at the end of one log, as #643 and #644 did, and the conflict keeps both.
    b.g(work(b), "checkout", "-q", "main"); put(b, "log.md", "start\n"); commit(b, "log");
    b.g(work(b), "checkout", "-q", "claude/card"); b.g(work(b), "merge", "-q", "--no-edit", "main");
    put(b, "log.md", "start\n\n## ours\n\nline\n"); commit(b, "ours");
    expect(check(b).code).toBe(3);
    card(b);
    b.g(work(b), "checkout", "-q", "main"); put(b, "log.md", "start\n\n## theirs\n\nother\n"); commit(b, "theirs");
    b.g(work(b), "checkout", "-q", "claude/card");
    b.g(work(b), "merge", "-q", "--no-commit", "-s", "ours", "main");
    put(b, "log.md", "start\n\n## theirs\n\nother\n\n## ours\n\nline\n"); commit(b, "merge log");
    expect(check(b).code).toBe(0);
    put(b, "log.md", "start\n\n## theirs\n\nother\n\n## ours\n\nedited\n"); commit(b, "edit");
    expect(check(b).code).toBe(3);
    card(b);
    onMain("a.txt");
    b.g(work(b), "merge", "-q", "--no-commit", "-s", "ours", "main");
    put(b, "a.txt", "both\n"); commit(b, "merge");
    expect(check(b)).toMatchObject({ code: 3, out: expect.stringContaining("stale") });
  });

  it("a card of an earlier pull request does not count, and a picture that was swapped is refused", () => {
    const b = box();
    branch(b);
    card(b);
    b.g(work(b), "checkout", "-q", "main"); b.g(work(b), "merge", "-q", "--no-ff", "-m", "m", "claude/card");
    branch(b, "claude/next");
    expect(check(b)).toMatchObject({ code: 3, out: expect.stringContaining("missing") });
    card(b, { png: sha256(Buffer.from("another")) });
    expect(check(b)).toMatchObject({ code: 3, out: expect.stringContaining("not the picture") });
  });

  it("asks for one plain Hebrew sentence", () => {
    expect(sentenceProblem(TEXT.changed)).toBeNull();
    expect(sentenceProblem("אין צורך לפתוח את GitHub.")).toBeNull();
    for (const bad of [undefined, "", "The scheduler now drains the queue", "משפט אחד כאן. ועוד אחד.", "שינינו את `server.ts` כאן", "שורה אחת\nושורה שנייה", `הפוך ${"\u202e"} לגמרי`, "א".repeat(141)]) {
      expect(sentenceProblem(bad), String(bad)).not.toBeNull();
    }
  });

  it("an unknown base is not a yes", () => {
    const b = box();
    expect(spawnSync("node", [script, "check", "--repo", work(b), "--base", "nowhere"]).status).toBe(2);
  });
});

describe("aos-deploy: the announcement carries the cards", () => {
  /** A box that can deploy, and an ntfy that keeps the headers and answers as told. */
  const setup = async (answer: (h: IncomingHttpHeaders) => number = () => 200) => {
    const b = await liveBox();
    await b.deploy(["--adopt"]);
    const got: { text: string; attach: unknown }[] = [];
    const ntfy = createServer((req, res) => {
      const parts: Buffer[] = [];
      req.on("data", (d: Buffer) => parts.push(d)).on("end", () => {
        got.push({ text: Buffer.concat(parts).toString("utf8"), attach: req.headers.attach });
        res.writeHead(answer(req.headers)); res.end("{}");
      });
    });
    await new Promise<void>((r) => ntfy.listen(0, "127.0.0.1", r));
    onTestFinished(() => { ntfy.close(); });
    /** Merges a change with its card. */
    const merge = (name: string, more: Record<string, unknown> = {}) => {
      const files = { [`docs/${name}.txt`]: `${name}\n` };
      b.g(work(b), "checkout", "-q", "-b", `try-${name}`);
      for (const [f, t] of Object.entries(files)) put(b, f, t);
      commit(b, name);
      const { content } = contentOf(work(b), "main", "HEAD");
      b.g(work(b), "checkout", "-q", "main");
      return b.merge({ ...files, [`docs/pr-cards/${name}.json`]: JSON.stringify({ ...TEXT, content, png: sha256(PNG), ...more }), [`docs/pr-cards/${name}.png`]: PNG });
    };
    const run = () => b.deploy(["--from-main"], "", { NTFY_SERVER: `http://127.0.0.1:${(ntfy.address() as AddressInfo).port}` });
    return { b, got, merge, run };
  };

  it("the sentences of every pull request in the range, newest first, and the newest picture", async () => {
    const { b, got, merge, run } = await setup();
    merge("one", { changed: "השינוי הראשון נכנס." });
    b.merge();
    const target = merge("two");
    expect((await run()).out).toContain("announcement: sent now");
    expect(got).toHaveLength(1);
    expect(got[0]!.attach).toBe(`https://raw.githubusercontent.com/o/r/${target}/docs/pr-cards/two.png`);
    expect(got[0]!.text.replace(/\d{3,}/g, "N")).toMatch(new RegExp(`^PR N\nמה השתנה: ${TEXT.changed}\nמה נרגיש: ${TEXT.feel}\nמה עלול להישבר: ${TEXT.risk}\n\nPR N: אין כרטיס\n\nPR N\nמה השתנה: השינוי הראשון נכנס\\.[\\s\\S]*\n\nmain is at `));
  });

  it("a merge without a click deploys when the box finds it ordinary, and is refused without its card", async () => {
    const { b, got, merge, run } = await setup();
    const byTheLane = (sha: string) => Object.assign([...prs.values()].find((p) => (p as { merge_commit_sha: string }).merge_commit_sha === sha)!, { merged_by: { login: "github-actions[bot]" } });
    const target = merge("one");
    byTheLane(target);
    expect((await run()).out).toContain("announcement: sent now");
    const later = { NOW: "2026-12-23T12:30:00Z" };
    expect(await b.deploy(["--from-main"], "", later)).toMatchObject({ code: 0, out: expect.stringContaining("PASS: the new release is live") });
    expect(await b.served()).toBe(target);
    byTheLane(b.merge({ "docs/more.txt": "1\n" }));
    const refused = await b.deploy(["--from-main"], "", later);
    expect(refused).toMatchObject({ code: 3, out: expect.stringMatching(/REFUSE {2}lane: #\d+ was merged without a click, but needed one: card/) });
    expect(await b.served()).toBe(target);
    expect(got).toHaveLength(1);
  });

  it("an outdated card is said, without its text or picture, and stops nothing", async () => {
    const { got, merge, run } = await setup();
    merge("one", { content: "0".repeat(64) });
    expect((await run()).out).toContain("announcement: sent now");
    expect(got[0]!.attach).toBeUndefined();
    expect(got[0]!.text).toMatch(/^PR \d+: הכרטיס לא מתאים לגרסה הזאת\n\nmain is at /);
  });

  it("many cards stay under the size where ntfy turns a message into a file", async () => {
    const { got, merge, run } = await setup();
    const long = "א".repeat(140);
    for (const name of ["a1", "a2", "a3", "a4", "a5"]) merge(name, { changed: long, feel: long, risk: long });
    await run();
    expect(Buffer.byteLength(got[0]!.text)).toBeLessThan(4096);
    expect(got[0]!.text).toContain("ועוד שינויים: 2");
  });

  it("when ntfy refuses the message with a picture, the plain one goes out", async () => {
    const { got, merge, run } = await setup((h) => (h.attach ? 400 : 200));
    merge("one");
    expect((await run()).out).toContain("announcement: sent now");
    expect(got.at(-1)!.text).toMatch(/^main is at /);
  });
});
