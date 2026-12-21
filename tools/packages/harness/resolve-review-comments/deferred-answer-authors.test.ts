/**
 * Who a `**deferred**` reply counts for: GitHub lists an app and a person of
 * one name under the same login, and only the person's permission is theirs.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { writeFakeProgram } from "../../../../lib/test-helpers/fake-program.ts";
import { ghPrBodyForge } from "../../../../packages/harness/src/skills/resolve-review-comments/lib/pr-body.ts";

const saved = {
  PATH: process.env.PATH,
  XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
};
let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "deferred-answer-authors-"));
  mkdirSync(join(dir, "bin"));
  // Answers an author's type only to a query and a filter that ask for it.
  writeFakeProgram(
    join(dir, "bin", "gh"),
    `#!/usr/bin/env bun
const args = process.argv.slice(2).join(" ");
const say = (value) => console.log(JSON.stringify(value));
const url = "https://github.com/example/project/pull/42#discussion_r";
const reply = (n, type) => ({
  url: url + n,
  body: "**deferred** — later",
  association: "NONE",
  login: "alice",
  ...(args.includes("author { login __typename }") && args.includes(".author.__typename")
    ? { accountType: type }
    : {}),
});
if (args.includes("reviewThreads"))
  say({ thread: url + 1, truncated: false, replies: [reply(2, "User"), reply(3, "Bot")] });
else if (args.includes("/comments")) process.exit(0);
else if (args.startsWith("repo view"))
  say({ nameWithOwner: "example/project", url: "https://github.com/example/project" });
else if (args.includes("api user")) console.log("someone-else");
else if (args.includes("collaborators/alice/permission")) say({ permission: "write" });
else process.exit(1);
`,
  );
  process.env.PATH = `${join(dir, "bin")}${delimiter}${saved.PATH ?? ""}`;
  process.env.XDG_CACHE_HOME = join(dir, "cache");
});

afterEach(() => {
  for (const [name, value] of Object.entries(saved))
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  rmSync(dir, { recursive: true, force: true });
});

test("an app named like a writer defers nothing on that writer's authority", async () => {
  const answers = await ghPrBodyForge().answers("42");
  expect(answers.map((a) => a.trustedAuthor)).toEqual([true, false]);
});
