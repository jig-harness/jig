import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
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

/** A tree whose `jig` lists only these commands and has no skill, agent or hook; it carries a copy of the workflow catalog, and the parity folder is this repository's (`PARITY`). */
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
  const listed = commands.map((c) => `  ${c.padEnd(12)}A command.`).join("\n");
  writeFileSync(
    join(root, "plugin", "jig.ts"),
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
  test("every supported workflow maps to a passing case or a retirement", () => {
    expect(verifyHubParity(REPO_ROOT)).toEqual([]);
  });

  test("removing a workflow's entry fails the completeness check", () => {
    const dir = copyParity();
    editWorkflows(dir, (list) => list.filter((w) => w.id !== "skill:followup"));
    expect(verifyHubParity(REPO_ROOT, dir)).toContain(
      "skill:followup is supported by the release but has no parity entry",
    );
  });

  test("removing a dispatcher action's entry fails the completeness check", () => {
    const dir = copyParity();
    editWorkflows(dir, (list) =>
      list.filter((w) => w.id !== "dispatcher:red-base"),
    );
    expect(verifyHubParity(REPO_ROOT, dir)).toContain(
      'dispatcher action "Red-base detection & check (`red-base-check`)" needs exactly one parity entry',
    );
  });

  test("removing a mapped case fails the completeness check", () => {
    const dir = copyParity();
    rmSync(join(dir, "cases", "followup-settle.json"));
    expect(verifyHubParity(REPO_ROOT, dir)).toContain(
      "skill:followup: case followup-settle does not exist",
    );
  });

  test("an entry without a case or a retirement fails", () => {
    const dir = copyParity();
    editWorkflows(dir, (list) =>
      list.map((w) => (w.id === "skill:review" ? { ...w, cases: [] } : w)),
    );
    expect(verifyHubParity(REPO_ROOT, dir)).toContain(
      "skill:review: map it to cases or to a retirement, exactly one of the two",
    );
  });

  test("a tree that dropped the dispatch, hub, send, ask and worker commands still passes against the captured release", () => {
    const tree = treeListing(["gc", "budget", "upgrade"]);
    expect(verifyHubParity(tree, PARITY)).toEqual([]);
  });

  test("a tree workflow with no parity entry still fails when the tree dropped others", () => {
    const tree = treeListing(["gc", "invented"]);
    expect(verifyHubParity(tree, PARITY)).toEqual([
      "cli:invented is supported by the release but has no parity entry",
    ]);
  });

  test("a tree whose top-level help fails fails closed despite a complete captured release", () => {
    const tree = treeListing(["gc", "budget", "upgrade"], { root: true });
    expect(verifyHubParity(tree, PARITY)).toContain(
      "the plugin's jig --help would not print",
    );
  });

  test("a tree whose listed command's help fails fails closed despite a complete captured release", () => {
    const tree = treeListing(["gc", "budget", "upgrade"], { command: "gc" });
    expect(verifyHubParity(tree, PARITY)).toContain(
      "the plugin's jig --help would not print",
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
