import { expect, test } from "bun:test";
import { OLDEST } from "../src/lib/repository.ts";
import { pagesAhead, unreadClaims, userPages } from "./check-version.ts";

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

test("a version nobody has read the claims against is refused", () => {
  expect(unreadClaims("v1.2.3", ["v1.2.2"])).toContain(
    "against v1.2.3. Read both pages",
  );
  expect(unreadClaims("v1.2.3", ["v1.2.2", "v1.2.3"])).toBeUndefined();
  // The gates build the site for this one.
  expect(unreadClaims(`v${OLDEST}`)).toBeUndefined();
});
