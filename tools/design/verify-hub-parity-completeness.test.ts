import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { verifyHubParity } from "./hub-parity/inventory.ts";
import {
  copyParity,
  editWorkflows,
  PARITY,
  REPO_ROOT,
  removeParityCopies,
  tempParityDir,
} from "./hub-parity/parity-copies.ts";

afterEach(removeParityCopies);

/** A tree whose `jig` (its harness source) lists only these commands and has no skill, agent or hook; it carries a copy of the workflow catalog, and the parity folder is this repository's (`PARITY`). */
function treeListing(
  commands: string[],
  failing: { root?: boolean; command?: string } = {},
): string {
  const root = tempParityDir("jig-hub-parity-tree-");
  mkdirSync(join(root, "design", "hub-protocol"), { recursive: true });
  cpSync(
    join(REPO_ROOT, "design", "hub-protocol", "catalog.md"),
    join(root, "design", "hub-protocol", "catalog.md"),
  );
  mkdirSync(join(root, "plugin"));
  mkdirSync(join(root, "packages", "harness", "src"), { recursive: true });
  const listed = commands.map((c) => `  ${c.padEnd(12)}A command.`).join("\n");
  writeFileSync(
    join(root, "packages", "harness", "src", "main.ts"),
    `const [name, ...rest] = process.argv.slice(2);
if (name === "--help") {
  if (${JSON.stringify(failing.root === true)}) process.exit(1);
  console.log(${JSON.stringify(`Usage: jig COMMAND\n\n${listed}\n`)});
  process.exit(0);
}
if (rest[0] === "--help") {
  if (name === ${JSON.stringify(failing.command ?? null)}) process.exit(1);
  console.log("Help.");
  process.exit(0);
}
process.exit(2);
`,
  );
  return root;
}

describe("hub parity record completeness", () => {
  test("a workflow that left the tree without a listed deletion is named", () => {
    const dir = copyParity();
    const path = join(dir, "deletions.json");
    const list = JSON.parse(readFileSync(path, "utf8")) as {
      deletions: { workflows: string[] }[];
    };
    for (const deletion of list.deletions)
      deletion.workflows = deletion.workflows.filter(
        (id) => id !== "skill:steward",
      );
    writeFileSync(path, JSON.stringify(list));
    const unlisted = verifyHubParity(REPO_ROOT, dir).filter((problem) =>
      problem.includes("lists no deletion of it"),
    );
    expect(unlisted).toEqual([
      "skill:steward: a captured release installs it and this tree does not, but deletions.json lists no deletion of it",
    ]);
  });

  test("a tree whose top-level help fails fails closed despite a complete captured release", () => {
    const tree = treeListing(["gc", "budget", "upgrade"], { root: true });
    expect(verifyHubParity(tree, PARITY)).toContain(
      "this tree's jig --help would not print",
    );
  });

  test("a tree whose listed command's help fails fails closed despite a complete captured release", () => {
    const tree = treeListing(["gc", "budget", "upgrade"], { command: "gc" });
    expect(verifyHubParity(tree, PARITY)).toContain(
      "this tree's jig --help would not print",
    );
  });

  test("a tree that dropped a command still requires the captured release's entry for it", () => {
    const dir = copyParity();
    editWorkflows(dir, (list) => list.filter((w) => w.id !== "cli:dispatch"));
    const tree = treeListing(["gc", "budget", "upgrade"]);
    expect(
      verifyHubParity(tree, dir).some(
        (problem) =>
          problem.includes("cli:dispatch") &&
          problem.includes("installed but has no parity entry"),
      ),
    ).toBe(true);
  });
});
