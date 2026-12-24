import { expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { FoldedRequest, RichText, agentInitial, splitRequest } from "./RichText.js";
import { replyText } from "./ProjectPlan.js";

it("draws chat text as paragraphs, lists, code and bold, never as markup", () => {
  const html = renderToStaticMarkup(<RichText text={"Hello **there** `x`\n\n- one\n- two\n\n1. a\n2. b\n\n```ts\nconst a = '<b>';\n```\n<script>alert(1)</script>"} />);
  expect(html).toContain("<strong>there</strong>");
  expect(html).toContain('<code dir="ltr">x</code>');
  expect(html).toContain('<ul dir="auto"><li>one</li><li>two</li></ul>');
  expect(html).toContain('<ol dir="auto"><li>a</li><li>b</li></ol>');
  expect(html).toContain("<pre class=\"rich-code\" dir=\"ltr\"><code>const a = &#x27;&lt;b&gt;&#x27;;</code></pre>");
  expect(html).toContain("&lt;script&gt;");
  expect(html).not.toContain("<script>");
  const mixed = renderToStaticMarkup(<RichText text={"Next steps:\n- Buy the materials\n- Check the studs"} />);
  expect(mixed).toContain('<p dir="auto">Next steps:</p><ul dir="auto"><li>Buy the materials</li><li>Check the studs</li></ul>');
});

it("folds a request that carries JSON to its plain lead and a preview, with its size", () => {
  const json = JSON.stringify({ title: "Shelf", steps: Array.from({ length: 8 }, (_, i) => `Step ${i} with some words`) });
  const text = `Save this project. Call diy.save_project once. ${json}`;
  expect(splitRequest(text)).toEqual({ lead: "Save this project. Call diy.save_project once.", data: json });
  const html = renderToStaticMarkup(<FoldedRequest text={text} />);
  expect(html).toContain('<p dir="auto">Save this project. Call diy.save_project once.</p>');
  expect(html).toMatch(/Show full request · JSON, \d+ B/);
  expect(splitRequest("Plan a shelf {small}")).toEqual({ lead: "Plan a shelf {small}", data: null });
  expect(renderToStaticMarkup(<FoldedRequest text="1+2" />)).not.toContain("Show");
  expect(renderToStaticMarkup(<FoldedRequest text={"word ".repeat(100)} />)).toContain("Show more");
});

it("leaves a valid plan block to the card and keeps other replies whole", () => {
  const data = { title: "Shelf", currency: "USD", totalCents: 4800, steps: ["Measure"], materials: [{ item: "Board", quantity: 2, unitCents: 2400 }] };
  const block = "```project-plan\n" + JSON.stringify({ type: "project-plan", data }) + "\n```";
  expect(replyText(`Here is the plan.\n\n${block}`)).toBe("Here is the plan.");
  expect(replyText(JSON.stringify({ type: "project-plan", data }))).toBe("");
  expect(replyText("Plain reply")).toBe("Plain reply");
  expect(agentInitial("personal-claude")).toBe("C");
  expect(agentInitial("work-codex")).toBe("X");
  expect(agentInitial(null)).toBe("A");
});

it("lets every paragraph and list pick its own direction, and keeps code left to right", () => {
  const html = renderToStaticMarkup(<RichText text={"17 כפול 3 הוא 51.\n\n- אחד\n- שתיים\n\nRun `npm test`.\n\n```sh\nls\n```"} />);
  expect(html).toContain('<p dir="auto">17 כפול 3 הוא 51.</p>');
  expect(html).toContain('<ul dir="auto"><li>אחד</li><li>שתיים</li></ul>');
  expect(html).toContain('<code dir="ltr">npm test</code>');
  expect(html).toContain('<pre class="rich-code" dir="ltr">');
});
