import { expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { RichText } from "./RichText.js";
import { cellNumber, chartOf, readTable } from "./rich-table.js";

const html = (text: string) => renderToStaticMarkup(<RichText text={text} />);
const REL = 'target="_blank" rel="noopener noreferrer"';

it("links https addresses and pages of this app, in a new tab that learns nothing about this one", () => {
  expect(html("See [the docs](https://nodejs.org/api).")).toContain(`<a class="rich-link" href="https://nodejs.org/api" ${REL} dir="auto">the docs</a>.`);
  expect(html("Go to https://nodejs.org/api, then")).toContain(`href="https://nodejs.org/api" ${REL} dir="auto">https://nodejs.org/api</a>, then`);
  expect(html("(https://en.wikipedia.org/wiki/Rust_(film))")).toContain('href="https://en.wikipedia.org/wiki/Rust_(film)"');
  expect(html("[Traces](#/traces) and [Usage](/#/usage)")).toMatch(/href="#\/traces".*href="#\/usage"/);
  expect(html("**see https://nodejs.org**")).toContain('<strong>see <a class="rich-link" href="https://nodejs.org/"');
  expect(html("[`plane.ts`](https://github.com/a/b)")).toContain('<code dir="ltr">plane.ts</code></a>');
  expect(html("הקובץ ב-https://nodejs.org.")).toContain('href="https://nodejs.org/"');
  expect(html("`https://nodejs.org`")).not.toContain("<a");
  expect(html("```\nhttps://nodejs.org\n```")).not.toContain("<a");
});

it.each([
  "[x](javascript:alert(1))", "[x](JaVaScRiPt:alert(1))", "[x](data:text/html,<script>1</script>)", "[x](http://nodejs.org)", "http://nodejs.org",
  "[x](https://google.com@evil.example/)", "https://user:pw@evil.example/", "[x](//evil.example)", "[x](https:evil.example)", "[x](https:\\\\evil.example)",
  "[x](https://evil.example\\@google.com)", "[x](java\u200bscript:alert(1))", "[x](https://a\u202egro.example)", "[x](vbscript:1)", "[x](file:///etc/passwd)",
  "[x](#/a\"onclick=1)", "[x](#token=1)", "[x](/api/auth/logout)", "[x](https://)", "https://",
])("keeps %s as text", text => {
  const out = html(text);
  expect(out).not.toContain("<a");
  expect(out.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">")).toContain(text);
});

it("never loads a picture: an image in an answer stays text", () => {
  const out = html("![chart](https://evil.example/p.png?q=secret) <img src=https://evil.example/x>");
  expect(out).not.toContain("<img");
  expect(out).toContain("![chart](https://evil.example/p.png?q=secret)");
});

it("says the real site when the words look like the address of another one", () => {
  const host = (text: string) => /class="rich-host" dir="ltr"> \(([^)]+)\)/.exec(html(text))?.[1];
  expect(host("[github.com/login](https://evil.example/login)")).toBe("evil.example");
  expect(host("[https://github.com](https://github.com.evil.example)")).toBe("github.com.evil.example");
  expect(host("[git\u200bhub.com](https://evil.example)")).toBe("evil.example");
  expect(host("[github\u2024com](https://evil.example)")).toBe("evil.example");
  expect(host("https://gіthub.com/login")).toMatch(/^xn--/);
  expect(host("[www.github.com/a](https://github.com/a)")).toBeUndefined();
  expect(host("[https://github.com/a/b.ts](https://github.com/a/b.ts)")).toBeUndefined();
  expect(host("[the pull request](https://github.com/a/b)")).toBeUndefined();
});

const TABLE = "| Agent | Missions | Share |\n|---|---|---|\n| Claude, **Opus** | 1,204 | 87% |\n| Codex | 7 | 5% |";

it("draws a pipe table, with numbers on the right", () => {
  const out = html(`Here it is:\n${TABLE}\nThat is all.`);
  expect(out).toContain('<p dir="auto">Here it is:</p><div class="rich-figure"');
  expect(out).toContain('<th scope="col" dir="auto">Agent</th><th scope="col" dir="auto" class="is-right">Missions</th>');
  expect(out).toContain('<td dir="auto">Claude, <strong>Opus</strong></td><td dir="auto" class="is-right">1,204</td><td dir="auto" class="is-right">87%</td>');
  expect(out).toContain('</table></div></div><p dir="auto">That is all.</p>');
  const own = html("A | B\n:-: | :--\na \\| b | 3\nshort |");
  expect(own).toContain('<td dir="auto" class="is-center">a | b</td><td dir="auto" class="is-left">3</td>');
  expect(own).toContain('<td dir="auto" class="is-center">short</td><td dir="auto" class="is-left"></td>');
  expect(html("| a |\n|---|\n| <img src=x onerror=1> [y](javascript:1) |")).not.toMatch(/<img|<a/);
});

it("keeps a broken table as text, with every word of it", () => {
  for (const text of ["| A | B |\n|---|\n| 1 | 2 |", "| A | B |\n| 1 | 2 |", "| A | B |\n|---|---|\n| 1 | 2 | 3 |", "Either a | b\nor not", "| A | B |\n|---|-x-|"]) {
    expect(html(text)).not.toContain("<table");
    expect(html(text).replace(/<br\/>/g, "\n")).toContain(text);
  }
});

it("shows a table that is still arriving once its header and separator are complete, and never goes back", () => {
  const rule = TABLE.indexOf("|\n| Claude");
  for (let end = 1; end <= TABLE.length; end++) {
    const drawn = html(TABLE.slice(0, end)).includes("<table");
    if (end > rule) expect(drawn, TABLE.slice(0, end)).toBe(true);
    if (end < TABLE.indexOf("---|\n") - 1) expect(drawn, TABLE.slice(0, end)).toBe(false);
  }
  const link = "[docs](https://nodejs.org/api)";
  for (let end = 1; end < link.length; end++) expect(html(link.slice(0, end))).not.toContain("<a");
});

it("lays a Hebrew table out from the right, and lets each cell read in its own direction", () => {
  const out = html("| סוכן | משימות |\n|---|---|\n| Claude | 18 |\n| קודקס | 7 |");
  expect(out).toContain('tabindex="0" dir="rtl"><table>');
  expect(out).toContain('<td dir="auto">Claude</td>');
  expect(html(TABLE)).toContain('tabindex="0" dir="ltr"><table>');
});

it("offers bars only for a table with names and whole numeric columns", () => {
  const chart = (text: string) => { const found = readTable(text.split("\n"), 0); return found && chartOf(found.table); };
  expect(chart(TABLE)).toEqual({ names: 0, columns: [{ at: 1, values: [1204, 7] }, { at: 2, values: [87, 5] }] });
  expect(chart("| n | who | cost |\n|--|--|--|\n| 1 | a | $2 |\n| 2 | b | $0 |")).toEqual({ names: 1, columns: [{ at: 0, values: [1, 2] }, { at: 2, values: [2, 0] }] });
  const one = (...cells: string[]) => chart(`| who | n |\n|---|---|\n${cells.map(c => `| x | ${c} |`).join("\n")}`);
  expect(one("14 min", "8 min")).not.toBeNull();
  for (const cells of [["1"], ["5%", "5"], ["5 min", "2 h"], ["1", ""], ["1", "-"], ["1", "many"], ["3", "-1"], ["0", "0"], Array<string>(21).fill("1")]) expect(one(...cells), cells.join()).toBeNull();
  expect(chart("| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |")).toBeNull();
  const out = html(TABLE);
  expect(out).toContain('<button type="button" aria-pressed="true">Table</button><button type="button" aria-pressed="false">Chart</button>');
  expect(out).toContain("<table");
  expect(html("| a | b |\n|---|---|\n| x | y |\n| z | w |")).not.toContain("<button");
});

it("reads the number and the unit of a cell", () => {
  expect(cellNumber("1,204")).toEqual({ value: 1204, unit: "" });
  expect(cellNumber("**87.5%**")).toEqual({ value: 87.5, unit: "%" });
  expect(cellNumber("$12.50")).toEqual({ value: 12.5, unit: "$" });
  expect(cellNumber("14 min")).toEqual({ value: 14, unit: "min" });
  expect(cellNumber("−3")).toEqual({ value: -3, unit: "" });
  for (const no of ["", "1,2", "v2.1", "10:30", "3 of 4", "2026-12-30", "12 34"]) expect(cellNumber(no)).toBeNull();
});

it("stays quick on an answer made to be slow to read", () => {
  const start = performance.now();
  for (const piece of ["[a](x", "![a](x", "[a](https://b(", "**[", "![", "|", "| a ", "https://a)"]) html(piece.repeat(20_000));
  html(`https://a.example/${")".repeat(100_000)}`);
  expect(performance.now() - start).toBeLessThan(5_000);
});
