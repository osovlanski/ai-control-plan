import { expect, it } from "vitest";
import { goalTitle } from "./goal-title.js";

it("keeps a short goal as it is", () => {
  expect(goalTitle("  Fix the retry loop. ")).toBe("Fix the retry loop.");
  expect(goalTitle("לסדר את התאמת החיובים")).toBe("לסדר את התאמת החיובים");
});
it("takes the first line, without a heading's marks", () => {
  expect(goalTitle("# Weekly summary\n\nRead it out loud every Friday.")).toBe("Weekly summary");
});
it("ends a long goal with its first sentence", () => {
  expect(goalTitle(`Build the page for all quotas. ${"It shows what is left. ".repeat(20)}`)).toBe("Build the page for all quotas");
});
it("cuts a long sentence after a whole word", () => {
  const title = goalTitle("Implement and verify the smallest change that lets a person see what every agent has left, on one page, before a mission starts");
  expect(title).toBe("Implement and verify the smallest change that lets a person see what every agent has…");
  expect(title.length).toBeLessThanOrEqual(91);
});
it("doesn't stop at a version, a file name or a short opening", () => {
  expect(goalTitle(`Hi. Update apps/web/package.json to 2.6.1 ${"and check every page again ".repeat(5)}`)).toMatch(/^Hi\. Update apps\/web\/package\.json to 2\.6\.1 and .*…$/);
});
it("cuts one endless word", () => expect(goalTitle("x".repeat(300))).toBe(`${"x".repeat(90)}…`));
