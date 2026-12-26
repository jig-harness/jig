import { afterEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scriptArgs } from "../skill-script.ts";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { gitCleanEnv } from "./scripts-harness.ts";

let dir: string | null = null;
afterEach(() => {
  if (dir !== null) {
    rmSync(dir, { recursive: true, force: true });
    dir = null;
  }
});

function gitHubRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "tracker-gh-refusal-"));
  dir = root;
  const env = gitCleanEnv();
  const git = (args: string[]) => {
    const r = spawnSync("git", args, { cwd: root, encoding: "utf8", env });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  };
  git(["init", "-q", "-b", "main"]);
  git(["remote", "add", "origin", "https://github.com/acme/app.git"]);
  mkdirSync(join(root, ".config"), { recursive: true });
  writeFileSync(
    join(root, ".config", "jig.yaml"),
    "issue_tracker:\n  adapter: github\n  github:\n    repository: acme/app\n  facets:\n    type:\n      store: label\n    priority:\n      store: label\n",
  );
  return root;
}

function runTracker(cwd: string, args: string[], input?: string) {
  return spawnSync(
    process.execPath,
    [...scriptArgs("do-item/tracker"), ...args],
    {
      cwd,
      input,
      encoding: "utf8",
      env: {
        ...gitCleanEnv(),
        JIG_OVERLAY: join(cwd, ".config", "jig.yaml"),
        GH_TOKEN: "test-token",
        JIG_GITHUB_GRAPHQL_URL: "http://127.0.0.1:1/graphql",
      },
    },
  );
}

describe("do-item tracker CLI: GitHub adapter refusals", () => {
  it("exits 3 with only the reason when updating labels on another repository's issue", () => {
    const cwd = gitHubRepo();
    const r = runTracker(
      cwd,
      ["update", "other/lib#3"],
      JSON.stringify({ addLabels: ["ui"] }),
    );
    expectSpawnExit(
      { exitCode: r.status, stdout: r.stdout, stderr: r.stderr },
      3,
    );
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe(
      "other/lib#3 is an issue of other/lib; its labels, priority, type, size or project can be changed only on issues of acme/app\n",
    );
  });

  it("exits 3 with only the reason when transitioning another repository's issue without a board", () => {
    const cwd = gitHubRepo();
    const r = runTracker(cwd, ["transition", "other/lib#3", "done"]);
    expectSpawnExit(
      { exitCode: r.status, stdout: r.stdout, stderr: r.stderr },
      3,
    );
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe(
      "other/lib#3 is an issue of other/lib; its workflow state can be changed only on issues of acme/app\n",
    );
  });
});
