/**
 * pr-plan.ts open — the Repair-Origin statement a bug-type repair must
 * carry in its commits. The plan warns when it is missing, names the three
 * values, accepts `unknown`, and refuses nothing.
 */
import { scriptArgs } from "../skill-script.ts";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../../lib/test-helpers/fake-program.ts";

const SCRIPT = scriptArgs("do-item/pr-plan");

let dir: string;
let repo: string;
let bin: string;
let overlayFile: string;
let n = 0;

function git(...args: string[]): void {
  const r = spawnSync("git", args, { cwd: repo, encoding: "utf8", env: env() });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

function env(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env))
    if (!k.startsWith("GIT_") && v !== undefined) out[k] = v;
  out.JIG_OVERLAY = overlayFile;
  out.PATH = `${bin}${delimiter}${process.env.PATH ?? ""}`;
  out.GIT_CONFIG_GLOBAL = join(dir, "gitconfig");
  out.GIT_CONFIG_NOSYSTEM = "1";
  out.GH_CALL_TIMEOUT = "10";
  return out;
}

function fakeGh(): void {
  const settings = join(dir, "settings.json");
  writeFileSync(
    settings,
    JSON.stringify({ allow_squash_merge: true, delete_branch_on_merge: true }),
  );
  writeFileSync(join(dir, "pulls.json"), JSON.stringify([]));
  writeFakeProgram(
    join(bin, "gh"),
    [
      "#!/bin/sh",
      'case "$1 $2" in',
      `  "api repos/{owner}/{repo}") cat "${settings}" ;;`,
      `  "pr list") cat "${join(dir, "pulls.json")}" ;;`,
      `  *) echo "unexpected gh $*" >&2; exit 3 ;;`,
      "esac",
      "",
    ].join("\n"),
  );
}

function plan(...args: string[]) {
  const r = spawnSync(process.execPath, [...SCRIPT, "open", ...args], {
    cwd: repo,
    encoding: "utf8",
    env: env(),
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

function commitMessage(message: string): void {
  n += 1;
  writeFileSync(join(repo, `change-${n}.txt`), `${n}\n`);
  git("add", `change-${n}.txt`);
  git("commit", "-q", "-m", message);
}

function issue(type: string | null): string {
  const file = join(dir, `issue-${n}.json`);
  writeFileSync(
    file,
    JSON.stringify({ identifier: "ENG-1", title: "t", labels: [], type }),
  );
  return file;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pr-plan-repair-origin-"));
  repo = join(dir, "repo");
  bin = join(dir, "bin");
  overlayFile = join(dir, "overlay.yaml");
  mkdirSync(repo);
  mkdirSync(bin);
  writeFileSync(
    join(dir, "gitconfig"),
    "[user]\n  name = t\n  email = t@example.com\n[init]\n  defaultBranch = main\n",
  );
  writeFileSync(
    overlayFile,
    "repository:\n  base_branch: main\nissue_tracker:\n  adapter: linear\n",
  );
  git("init", "-q");
  writeFileSync(join(repo, "base.txt"), "line 0\n");
  git("add", "base.txt");
  git("commit", "-q", "-m", "feat: base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("switch", "-q", "-c", "eng-1-work");
  fakeGh();
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("repair origin statement", () => {
  it("names a missing statement and the three values for bug-type work", () => {
    commitMessage("fix: repair");
    const r = plan("--issue-json", issue("bug"), "--json");
    expectSpawnExit(
      { exitCode: r.code, stdout: r.stdout, stderr: r.stderr },
      0,
    );
    const warnings = JSON.parse(r.stdout).warnings.join("\n");
    expect(warnings).toContain("no Repair-Origin statement");
    expect(warnings).toContain("a change (#<PR> or <commit>");
    expect(warnings).toContain("none");
    expect(warnings).toContain("unknown");
  });

  it("accepts unknown, none and a named change", () => {
    for (const value of [
      "unknown",
      "none",
      "#42 (base probe)",
      "0123456789abcdef (bisect)",
    ]) {
      git("reset", "-q", "--hard", "refs/remotes/origin/main");
      commitMessage(`fix: repair\n\nRepair-Origin: ${value}`);
      const r = plan("--issue-json", issue("bug"), "--json");
      expectSpawnExit(
        { exitCode: r.code, stdout: r.stdout, stderr: r.stderr },
        0,
      );
      expect(JSON.parse(r.stdout).warnings.join("\n")).not.toContain(
        "Repair-Origin",
      );
    }
  });

  it("reports a malformed value or repeated statements without refusing", () => {
    for (const message of [
      "fix: repair\n\nRepair-Origin: someday",
      "fix: repair\n\nRepair-Origin: none\nRepair-Origin: unknown",
    ]) {
      git("reset", "-q", "--hard", "refs/remotes/origin/main");
      commitMessage(message);
      const r = plan("--issue-json", issue("bug"), "--json");
      expectSpawnExit(
        { exitCode: r.code, stdout: r.stdout, stderr: r.stderr },
        0,
      );
      expect(JSON.parse(r.stdout).warnings.join("\n")).toMatch(
        /malformed Repair-Origin|two Repair-Origin statements/,
      );
    }
  });

  it("reports repeated statements across commits in one change", () => {
    commitMessage("fix: first\n\nRepair-Origin: none");
    commitMessage("fix: second\n\nRepair-Origin: #42 (bisect)");
    const r = plan("--issue-json", issue("bug"), "--json");
    expectSpawnExit(
      { exitCode: r.code, stdout: r.stdout, stderr: r.stderr },
      0,
    );
    expect(JSON.parse(r.stdout).warnings.join("\n")).toContain(
      "multiple Repair-Origin statements",
    );
  });

  it("ignores statements on commits brought in by a foreign merge", () => {
    git("switch", "-q", "-c", "foreign", "refs/remotes/origin/main");
    commitMessage("fix: foreign repair\n\nRepair-Origin: #99 (bisect)");
    git("switch", "-q", "eng-1-work");
    commitMessage("fix: this repair");
    git("merge", "-q", "--no-ff", "foreign", "-m", "Merge foreign");
    const r = plan("--issue-json", issue("bug"), "--json");
    expectSpawnExit(
      { exitCode: r.code, stdout: r.stdout, stderr: r.stderr },
      0,
    );
    const warnings = JSON.parse(r.stdout).warnings.join("\n");
    expect(warnings).toContain("no Repair-Origin statement");
  });

  it("does not conflict with a statement brought in by a foreign merge", () => {
    git("switch", "-q", "-c", "foreign", "refs/remotes/origin/main");
    commitMessage("fix: foreign repair\n\nRepair-Origin: #99 (bisect)");
    git("switch", "-q", "eng-1-work");
    commitMessage("fix: this repair\n\nRepair-Origin: #42 (bisect)");
    git("merge", "-q", "--no-ff", "foreign", "-m", "Merge foreign");
    const r = plan("--issue-json", issue("bug"), "--json");
    expectSpawnExit(
      { exitCode: r.code, stdout: r.stdout, stderr: r.stderr },
      0,
    );
    const warnings = JSON.parse(r.stdout).warnings.join("\n");
    expect(warnings).not.toContain("Repair-Origin");
  });

  it("does not ask non-bug work for a statement", () => {
    commitMessage("feat: add a feature");
    const r = plan("--issue-json", issue("feature"), "--json");
    expectSpawnExit(
      { exitCode: r.code, stdout: r.stdout, stderr: r.stderr },
      0,
    );
    expect(JSON.parse(r.stdout).warnings.join("\n")).not.toContain(
      "Repair-Origin",
    );
  });
});
