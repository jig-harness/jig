import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { git } from "../../tools/plugin/artifact.ts";
import { OLDEST, VERSION_VARIABLE } from "../src/lib/repository.ts";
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
    expect.stringContaining("against v1.2.4. Read these pages"),
  ]);
  expect(problems("v1.2.3", false, pages, read)).toEqual([
    expect.stringContaining("1 page(s) ask for the standalone harness"),
    "/",
  ]);
  expect(problems("v1.2.4", false, pages, read)).toEqual([
    expect.stringContaining("against v1.2.4. Read these pages"),
    expect.stringContaining("1 page(s) ask for the standalone harness"),
    "/",
  ]);
  // The gates build the site for this one.
  expect(problems(`v${OLDEST}`, true, pages)).toEqual([]);
});

test("the command's exit status refuses a version nobody has read, and passes one that was read", () => {
  const root = mkdtempSync(join(tmpdir(), "check-version-"));
  try {
    const read = `v${OLDEST}`;
    const unread = "v9999.0.0";
    for (const [path, text] of [
      ["plugin/runtime/standalone-harness.ts", "export {};\n"],
      ["modules/README.md", "# M\n"],
      ["profiles/README.md", "# P\n"],
      ["website/dist/index.html", "<p>Install the plugin.</p>"],
    ] as const) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    git(root, ["init", "-q", "-b", "main"]);
    git(root, ["add", "-A"]);
    git(root, [
      ...["-c", "user.name=t", "-c", "user.email=t@example.com"],
      ...["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"],
      ...["commit", "-q", "-m", "one"],
    ]);
    for (const tag of [read, unread])
      git(root, ["update-ref", `refs/tags/${tag}`, "HEAD"]);

    const command = fileURLToPath(new URL("check-version.ts", import.meta.url));
    const check = (version: string) =>
      Bun.spawnSync([process.execPath, command, join(root, "website")], {
        env: { ...process.env, [VERSION_VARIABLE]: version },
        stdout: "pipe",
        stderr: "pipe",
      });
    const refused = check(unread);
    expectSpawnExit(refused, 1);
    expect(refused.stderr.toString()).toContain(`against ${unread}.`);
    const passed = check(read);
    expectSpawnExit(passed, 0);
    expect(passed.stdout.toString()).toContain(`describe ${read}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
