/**
 * The merged-size distribution command: reads a window of merged pull
 * requests from local history, their linked issue's size and kind of work
 * from the tracker, and prints authored size with the share over a budget.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { writeFakeProgram } from "../../../../lib/test-helpers/fake-program.ts";

const SCRIPT = join(
  import.meta.dir,
  "../../../../packages/harness/src/skills/do-item/size-distribution.ts",
);

let dir: string;
let repo: string;
let bin: string;
let overlayFile: string;

function env(): Record<string, string> {
  const e: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith("GIT_") || v === undefined) continue;
    e[k] = v;
  }
  e.JIG_OVERLAY = overlayFile;
  e.JIG_USER_LAYER = "off";
  e.JIG_CONSUMER_ROOT = repo;
  e.PATH = `${bin}${delimiter}${process.env.PATH ?? ""}`;
  e.GIT_CONFIG_GLOBAL = join(dir, "gitconfig");
  e.GIT_CONFIG_NOSYSTEM = "1";
  return e;
}

function git(...args: string[]): void {
  const r = spawnSync("git", args, { cwd: repo, encoding: "utf8", env: env() });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

function commit(file: string, lines: number, message: string): void {
  const path = join(repo, file);
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(
    path,
    Array.from({ length: lines }, (_, i) => `line ${i}`).join("\n") + "\n",
  );
  git("add", file);
  git("commit", "-q", "-m", message);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "size-distribution-"));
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
    [
      "issue_tracker:",
      "  adapter: linear",
      "pull_requests:",
      "  size_budget: 20",
      "  size_ranges:",
      "    - { size: xs, min: 1, max: 10 }",
      "    - { size: small, min: 11, max: 100 }",
      "",
    ].join("\n"),
  );
  writeFakeProgram(
    join(bin, "gh"),
    [
      "#!/bin/sh",
      'if [ "$1 $2" != "issue view" ]; then exit 3; fi',
      'case "$3" in',
      '  1) echo \'{"labels":[{"name":"bug"},{"name":"xs"}]}\' ;;',
      '  10) echo \'{"labels":[{"name":"feature"},{"name":"small"}]}\' ;;',
      "  *) exit 3 ;;",
      "esac",
      "",
    ].join("\n"),
  );
  git("init", "-q");
  commit("base.txt", 1, "feat: base");
  commit("src/a.ts", 5, "feat: small fix (#2)\n\nFixes #1");
  commit("src/b.ts", 50, "fix: large change (#3)\n\nFixes #10");
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("size-distribution.ts", () => {
  it("prints authored size by issue size and kind of work with the share over the budget", () => {
    const r = spawnSync(
      process.execPath,
      [SCRIPT, "--days", "90", "--budget", "20", "--json"],
      { cwd: repo, encoding: "utf8", env: env() },
    );
    expect(r.status).toBe(0);
    const report = JSON.parse(r.stdout);
    expect(report.total).toBe(2);
    expect(
      report.groups.map(
        (g: { size: string; workType: string; count: number }) => [
          g.size,
          g.workType,
          g.count,
        ],
      ),
    ).toEqual([
      ["xs", "bug", 1],
      ["small", "feature", 1],
    ]);
    expect(report.groups[1].shareOver).toBe(1);
    expect(report.overall.over).toBe(1);
    expect(report.overall.shareOver).toBe(0.5);
    expect(report.ranges).toEqual([
      { size: "xs", min: 5, max: 5 },
      { size: "small", min: 50, max: 50 },
    ]);
  });
});
