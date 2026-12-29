import { expect, test } from "bun:test";
import { OLDEST } from "../src/lib/repository.ts";
import { pagesAhead, problems, userPages } from "./check-version.ts";

test("names the user's pages that ask for the standalone harness, by name or by command", () => {
  const pages = new Map([
    ["/adopt/plugin/", "<p>Install the <b>standalone</b>\n harness first.</p>"],
    ["/docs/", "<p>It needs the standalone harness.</p>"],
    ["/docs/how-it-works/", "<p>Install the standalone<br>harness first.</p>"],
    ["/modules/M14/", "<pre><code>jig skill fix-ci probe-base</code></pre>"],
    ["/protocol/", "<pre><code>jig  skill fix-ci probe-base</code></pre>"],
    ["/skills/audit/", '<p title="standalone harness">Run the audit.</p>'],
    ["/skills/jig/", "<p>The <code>jig</code> skill answers.</p>"],
    ["/glossary/", "<p>Standalone harness: the separate jig.</p>"],
    ["/docs/evidence/", "<p>The standalone harness is tested.</p>"],
  ]);
  expect(pagesAhead(pages)).toEqual([
    "/adopt/plugin/",
    "/docs/",
    "/docs/how-it-works/",
    "/modules/M14/",
    "/protocol/",
  ]);
});

test("a site without a page for users has nothing to check", () => {
  expect(userPages(["/glossary/", "/factory/line/"])).toEqual([]);
  expect(userPages(["/", "/docs/", "/docs/evidence/"])).toEqual([
    "/",
    "/docs/",
  ]);
});

test("a build is refused for a version nobody has read the claims against", () => {
  const pages = new Map([["/", "<p>Install the standalone harness.</p>"]]);
  const read = ["v1.2.2", "v1.2.3"];
  expect(problems("v1.2.3", true, pages, read)).toEqual([]);
  expect(problems("v1.2.4", true, pages, read)).toEqual([
    expect.stringContaining("against v1.2.4. Read both pages"),
  ]);
  expect(problems("v1.2.3", false, pages, read)).toEqual([
    expect.stringContaining("1 page(s) ask for the standalone harness"),
    "/",
  ]);
  expect(problems("v1.2.4", false, pages, read)).toEqual([
    expect.stringContaining("against v1.2.4. Read both pages"),
    expect.stringContaining("1 page(s) ask for the standalone harness"),
    "/",
  ]);
  // The gates build the site for this one.
  expect(problems(`v${OLDEST}`, true, pages)).toEqual([]);
});
