import { expect, test } from "bun:test";
import { pagesAhead } from "./check-version.ts";

const pages = new Map([
  ["/adopt/plugin/", "<p>Install the standalone\n harness first.</p>"],
  ["/skills/audit/", "<p>Run the audit.</p>"],
  ["/modules/M14/", "<p>Run it from the Standalone harness.</p>"],
  ["/glossary/", "<p>Standalone harness: the separately installed jig.</p>"],
]);

test("names the user's pages that ask for a harness the installable version does not have", () => {
  expect(pagesAhead(pages, "# The plugin\n\nInstall it.")).toEqual([
    "/adopt/plugin/",
    "/modules/M14/",
  ]);
});

test("lets them ask for it once the installable version does", () => {
  expect(pagesAhead(pages, "Install the standalone harness.")).toEqual([]);
});
