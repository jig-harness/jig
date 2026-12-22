/**
 * `facts` end to end in a scratch clone with a stand-in `gh`: which branch's
 * settings a merged pull request is followed up under when the clone lacks
 * that branch, cannot fetch it, or the pull request is retargeted meanwhile.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../../lib/test-helpers/fake-program.ts";
import { readRun } from "../../../../packages/harness/src/skills/followup/lib/run.ts";
import { gitRun, repository, runScript, write } from "./helpers.ts";

const arm = (id: string) =>
  `followup:\n  arms:\n    - id: ${id}\n      skill: /team:verify\n`;

/**
 * A clone whose remote has `main`, naming `next` the integration branch, and
 * `next` with an arm of its own and a merged pull request; the clone never
 * fetched `next`, and its working tree declares another arm.
 */
function merged(): { root: string; merge: string } {
  const root = repository({
    ".config/jig.yaml": "repository:\n  base_branch: next\n",
  });
  gitRun(root, "checkout", "-q", "-b", "work");
  write(root, ".config/jig.yaml", arm("reviewed"));
  gitRun(root, "commit", "-qam", "change (#7)");
  gitRun(root, "push", "-q", "origin", "HEAD:refs/heads/next");
  const merge = gitRun(root, "rev-parse", "HEAD");
  gitRun(root, "update-ref", "-d", "refs/remotes/origin/next");
  write(root, ".config/jig.yaml", arm("unreviewed"));
  return { root, merge };
}

/** A `gh` answering for pull request 7, based on each of `bases` in turn; the last one stays. */
function forge(merge: string, bases: string[]): Record<string, string> {
  const dir = mkdtempSync(join(tmpdir(), "jig-followup-gh-"));
  writeFakeProgram(
    join(dir, "gh"),
    `#!/usr/bin/env bun
const { appendFileSync, readFileSync } = require("node:fs");
const args = process.argv.slice(2);
const say = (value) => console.log(JSON.stringify(value));
const bases = ${JSON.stringify(bases)};
if (args[0] === "pr") {
  const log = ${JSON.stringify(join(dir, "views"))};
  appendFileSync(log, ".");
  const reads = readFileSync(log, "utf8").length;
  say({
    number: 7, url: "https://github.com/acme/app/pull/7", title: "change",
    state: "MERGED", mergeCommit: { oid: ${JSON.stringify(merge)} },
    baseRefName: bases[Math.min(reads, bases.length) - 1],
    headRefName: "topic", headRefOid: ${JSON.stringify(merge)}, body: "",
    labels: [], files: [], commits: [], closingIssuesReferences: [],
  });
} else if (args[0] === "repo") say({ nameWithOwner: "acme/app", defaultBranchRef: { name: "main" } });
else if (args[1]?.startsWith("repos/acme/app/rules/branches/next")) say([{ type: "pull_request" }]);
else { console.error("unexpected gh " + args.join(" ")); process.exit(1); }
`,
  );
  return {
    PATH: `${dir}${delimiter}${process.env.PATH ?? ""}`,
    JIG_GH_CACHE: "off",
    JIG_FORGE_BUDGET: "off",
  };
}

describe("the settings a merged pull request is followed up under", () => {
  test("are the integration branch's, fetched, where the clone never had it", () => {
    const { root, merge } = merged();
    const out = runScript(root, ["facts", "7"], forge(merge, ["next"]));
    expectSpawnExit(out, 0);
    expect(JSON.parse(out.stdout)).toMatchObject({
      integrationBranch: "next",
      policyCommit: merge,
    });
    const run = readRun(root, 7);
    expect(run.ok && run.value.arms.apply).toContain("reviewed");
    expect(run.ok && run.value.arms.apply).not.toContain("unreviewed");
  });

  test("are refused, never the working tree's, where that branch cannot be fetched", () => {
    const { root, merge } = merged();
    gitRun(root, "push", "-q", "origin", ":refs/heads/next");
    const out = runScript(root, ["facts", "7"], forge(merge, ["next"]));
    expectSpawnExit(out, 1);
    expect(out.stderr).toContain("origin/next could not be fetched");
    expect(out.stdout).toBe("");
    expect(readRun(root, 7).ok).toBe(false);
  });

  test("are refused for a pull request retargeted while the facts were read", () => {
    const { root, merge } = merged();
    const out = runScript(root, ["facts", "7"], forge(merge, ["next", "main"]));
    expectSpawnExit(out, 1);
    expect(out.stderr).toContain("retargeted from next to main");
    expect(readRun(root, 7).ok).toBe(false);
  });
});
