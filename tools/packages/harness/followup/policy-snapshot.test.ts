/**
 * `facts` end to end in a scratch clone with a stand-in `gh`: which branch's
 * settings a merged pull request is followed up under when the clone lacks
 * that branch, cannot fetch it, or the pull request is retargeted meanwhile.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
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

const catalogOf = (area: string, extra = "") => `areas:
  ${area}:
    title: "Area"
    category: library
    paths: ["src/**"]
    workspace: []
    impliedBy: []
    deployTier: none
${extra}`;

/** As `merged`, with a catalog on `next` that the working tree replaces, declaring a field for itself. */
function mergedWithCatalog(): { root: string; merge: string } {
  const drive = "drive:\n  change_areas_catalog: areas.yaml\n";
  const root = repository({
    ".config/jig.yaml": "repository:\n  base_branch: next\n",
  });
  gitRun(root, "checkout", "-q", "-b", "work");
  write(root, ".config/jig.yaml", drive);
  write(root, "areas.yaml", catalogOf("core"));
  write(root, "src/app.ts", "export const v = 1;\n");
  gitRun(root, "add", "-A");
  gitRun(root, "commit", "-qm", "change (#7)");
  gitRun(root, "push", "-q", "origin", "HEAD:refs/heads/next");
  const merge = gitRun(root, "rev-parse", "HEAD");
  write(
    root,
    ".config/jig.yaml",
    `${drive}  change_areas_fields:\n    area:\n      reviewRisk: [high]\n`,
  );
  write(root, "areas.yaml", catalogOf("harmless", "    reviewRisk: high\n"));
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

  test("classify the change by that branch's catalog, never the working tree's", () => {
    const { root, merge } = mergedWithCatalog();
    const out = runScript(root, ["facts", "7"], forge(merge, ["next"]));
    expectSpawnExit(out, 0);
    expect(JSON.parse(out.stdout).changeAreas).toMatchObject({
      known: true,
      seedAreas: ["core"],
    });
  });

  test("verifies Part of candidates against the GitHub tracker and notes unchecked keys", () => {
    const config = [
      "issue_tracker:",
      "  adapter: github",
      "  github: { repository: acme/app }",
      "  facets:",
      "    type: { store: label }",
      "    priority: { store: label }",
      "",
    ].join("\n");
    const root = repository({ ".config/jig.yaml": config });
    gitRun(root, "checkout", "-q", "-b", "work");
    write(root, "change.txt", "hello\n");
    gitRun(root, "add", "change.txt");
    gitRun(root, "commit", "-qm", "change (#1720)");
    gitRun(root, "push", "-q", "origin", "HEAD:refs/heads/main");
    const merge = gitRun(root, "rev-parse", "HEAD");
    const dir = mkdtempSync(join(tmpdir(), "jig-followup-epic-gh-"));
    try {
      const body = [
        "**Supersedes the forecast part of #1715.**",
        "",
        "Closes #1720",
        "Part of #1615",
        "Part of #1716",
        "Part of #1717",
        "Part of #1718",
      ].join("\n");
      writeFakeProgram(
        join(dir, "gh"),
        `#!/usr/bin/env bun
const args = process.argv.slice(2);
const say = (value) => console.log(JSON.stringify(value));
const reply = (value) => process.stdout.write("HTTP/2.0 200 OK\\r\\n\\r\\n" + JSON.stringify(value));
if (args[0] === "pr") {
  say({
    number: 1720, url: "https://github.com/acme/app/pull/1720", title: "change",
    state: "MERGED", mergeCommit: { oid: ${JSON.stringify(merge)} },
    baseRefName: "main", headRefName: "topic", headRefOid: ${JSON.stringify(merge)},
    body: ${JSON.stringify(body)}, labels: [], files: ["change.txt"],
    commits: [${JSON.stringify(merge)}], closingIssuesReferences: [],
  });
} else if (args[0] === "api" && args[1] === "graphql") {
  const payload = JSON.parse(await Bun.stdin.text());
  const num = Number(payload.variables?.number);
  const issue = (number, labels) => ({
    id: "I_" + number, number, title: "Issue " + number, body: "",
    url: "https://github.com/acme/app/issues/" + number,
    createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    closedAt: null, state: "OPEN", stateReason: null,
    repository: { nameWithOwner: "acme/app" },
    labels: { pageInfo: { hasNextPage: false }, nodes: labels.map((name) => ({ name })) },
    assignees: { totalCount: 0, nodes: [] },
    milestone: null, parent: null,
    subIssues: { pageInfo: { hasNextPage: false }, nodes: [] },
  });
  if (num === 1615) reply({ data: { repository: { issue: issue(1615, ["epic"]) } } });
  else if (num === 1716) {
    reply({
      data: { repository: { issue: null } },
      errors: [{ type: "NOT_FOUND", message: "Could not resolve to an Issue with the number of 1716." }],
    });
  } else if (num === 1717) reply({ data: { repository: { issue: issue(1717, ["bug"]) } } });
  else if (num === 1718) { process.stdout.write("HTTP/2.0 403 Forbidden\\r\\n\\r\\n" + JSON.stringify({ message: "forbidden" })); process.exit(1); }
  else { console.error("unexpected issue " + num); process.exit(1); }
} else {
  console.error("unexpected gh " + args.join(" "));
  process.exit(1);
}
`,
      );
      const out = runScript(root, ["facts", "1720"], {
        PATH: `${dir}${delimiter}${process.env.PATH ?? ""}`,
        JIG_GH_CACHE: "off",
        JIG_FORGE_BUDGET: "off",
        GH_TOKEN: "test-token",
      });
      expectSpawnExit(out, 0);
      const parsed = JSON.parse(out.stdout) as {
        epics: string[];
        links: Array<{ key: string; kind: string }>;
        notes: string[];
      };
      expect(parsed.epics).toEqual(["#1615", "#1718"]);
      expect(parsed.links.map((l) => [l.key, l.kind])).toEqual([
        ["#1720", "closes"],
        ["#1717", "contributes"],
      ]);
      expect(parsed.notes).toContainEqual(
        expect.stringMatching(/#1718.*not checked/i),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
