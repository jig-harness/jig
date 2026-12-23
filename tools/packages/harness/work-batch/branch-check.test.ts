/**
 * The branch-name check for a batch's working branch: a batch keeps only a
 * branch whose every issue key is one of its `Closes` rows, because a
 * tracker integration closes every issue key in a branch name on merge.
 */
import { afterAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  numberKeys,
  teamKeys,
} from "../../../../plugin/shared/tracker/keys.ts";
import { checkHarnessBranch } from "../../../../packages/harness/src/skills/work-batch/lib/branch-check.ts";
import { scriptArgs } from "../skill-script.ts";

const scratch: string[] = [];
afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

function consumer(config: string): string {
  const dir = mkdtempSync(join(tmpdir(), "work-batch-branch-"));
  scratch.push(dir);
  mkdirSync(join(dir, ".config"));
  writeFileSync(join(dir, ".config", "jig.yaml"), config);
  return dir;
}

function childEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env))
    if (v !== undefined && !k.startsWith("JIG__")) env[k] = v;
  delete env.JIG_OVERLAY;
  delete env.JIG_CONSUMER_ROOT;
  return env;
}

function runCli(cwd: string, args: string[]) {
  return spawnSync(
    process.execPath,
    [...scriptArgs("work-batch/branch-check"), ...args],
    { cwd, env: childEnv(), encoding: "utf8" },
  );
}

const LINEAR = "issue_tracker:\n  adapter: linear\n  team: ENG\n";
const LINEAR_KEYS = teamKeys("ENG");
const GITHUB_KEYS = numberKeys("acme/app");

describe("checkHarnessBranch", () => {
  it("keeps a branch that names a row of the batch", () => {
    const r = checkHarnessBranch(
      "eng-12-add-export",
      ["ENG-12", "ENG-13"],
      LINEAR_KEYS,
      "{key_lower}-{slug}",
    );
    expect(r).toMatchObject({ keep: true, keys: ["ENG-12"] });
    expect(r.reason).toContain("Closes rows");
  });

  it("refuses a branch named after an issue outside the rows", () => {
    const r = checkHarnessBranch(
      "eng-324-add-export",
      ["ENG-12", "ENG-13"],
      LINEAR_KEYS,
      "{key_lower}-{slug}",
    );
    expect(r).toMatchObject({ keep: false, outside: ["ENG-324"] });
    expect(r.reason).toContain("ENG-324");
    expect(r.reason).toContain("ENG-12, ENG-13");
    expect(r.reason).toContain("pr-plan branch");
  });

  it.each([
    ["eng-12-fix-eng-324", ["ENG-12", "ENG-324"]],
    ["users/alice/eng-324-fix", ["ENG-324"]],
    ["fix_ENG-324", ["ENG-324"]],
  ])("refuses %s for a key outside the pattern's place", (branch, named) => {
    const r = checkHarnessBranch(
      branch,
      ["ENG-12"],
      LINEAR_KEYS,
      "{key_lower}-{slug}",
    );
    expect(r).toMatchObject({ keep: false, keys: named, outside: ["ENG-324"] });
  });

  it("keeps a branch whose every key is a row, and reads no key inside a word", () => {
    const check = (branch: string) =>
      checkHarnessBranch(
        branch,
        ["ENG-12", "ENG-13"],
        LINEAR_KEYS,
        "{key_lower}-{slug}",
      );
    expect(check("eng-12-and-eng-13")).toMatchObject({
      keep: true,
      keys: ["ENG-12", "ENG-13"],
    });
    expect(check("strateng-7-notes")).toMatchObject({ keep: true, keys: [] });
  });

  it("keeps a branch that names no issue key", () => {
    const r = checkHarnessBranch(
      "release-notes",
      ["ENG-12"],
      LINEAR_KEYS,
      "{key_lower}-{slug}",
    );
    expect(r).toMatchObject({ keep: true, keys: [] });
  });

  it("reads a row written in another case", () => {
    const r = checkHarnessBranch(
      "eng-12-add-export",
      ["eng-12"],
      LINEAR_KEYS,
      "{key_lower}-{slug}",
    );
    expect(r.keep).toBe(true);
  });

  it("reads a GitHub number key only where the pattern puts it", () => {
    expect(
      checkHarnessBranch(
        "13-fix-12-columns",
        ["#13"],
        GITHUB_KEYS,
        "{key}-{slug}",
      ),
    ).toMatchObject({ keep: true, keys: ["#13"] });
    const r = checkHarnessBranch(
      "12-add-export",
      ["#13"],
      GITHUB_KEYS,
      "{key}-{slug}",
    );
    expect(r).toMatchObject({ keep: false, outside: ["#12"] });
  });
});

describe("work-batch branch-check", () => {
  it("keeps a branch naming a row", () => {
    const r = runCli(consumer(LINEAR), [
      "--branch",
      "eng-12-add-export",
      "--closes",
      "ENG-12,ENG-13",
    ]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("keep:");
  });

  it("refuses a branch naming the parent epic instead of a row", () => {
    const r = runCli(consumer(LINEAR), [
      "--branch",
      "eng-324-add-export",
      "--closes",
      "ENG-12,ENG-13",
    ]);
    expect(r.status).toBe(3);
    expect(r.stdout).toContain("refuse:");
    expect(r.stdout).toContain("ENG-324");
  });

  it("prints the check as JSON", () => {
    const r = runCli(consumer(LINEAR), [
      "--branch",
      "eng-324-add-export",
      "--closes",
      "ENG-12",
      "--json",
    ]);
    expect(r.status).toBe(3);
    expect(JSON.parse(r.stdout)).toMatchObject({
      branch: "eng-324-add-export",
      keys: ["ENG-324"],
      outside: ["ENG-324"],
      keep: false,
    });
  });

  it("refuses a missing branch or row key as usage", () => {
    const dir = consumer(LINEAR);
    expect(runCli(dir, ["--closes", "ENG-12"]).status).toBe(2);
    expect(runCli(dir, ["--branch", "eng-12-x", "--closes", " "]).status).toBe(
      2,
    );
  });
});
