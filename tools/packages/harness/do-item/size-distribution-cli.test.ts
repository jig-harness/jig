/**
 * The merged-size distribution command: reads a window of merged pull
 * requests from an explicit integration ref, measures two-parent merges
 * against their first parent, resolves issue metadata through the configured
 * tracker port, and guards against bad flags, partial failures and missing
 * enrichment.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { sizeDistributionMain } from "../../../../packages/harness/src/skills/do-item/size-distribution.ts";
import { parsePrPolicy } from "../../../../plugin/shared/drive/pr-policy.ts";
import { teamKeys } from "../../../../plugin/shared/tracker/keys.ts";
import type { Issue, Tracker } from "../../../../plugin/shared/tracker/port.ts";
import { FacetReadStopped } from "../../../../plugin/shared/tracker/facets/bounds.ts";

const SCRIPT = join(
  import.meta.dir,
  "../../../../packages/harness/src/skills/do-item/size-distribution.ts",
);

let dir: string;
let repo: string;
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
  e.GIT_CONFIG_GLOBAL = join(dir, "gitconfig");
  e.GIT_CONFIG_NOSYSTEM = "1";
  return e;
}

function git(...args: string[]): string {
  const r = spawnSync("git", args, { cwd: repo, encoding: "utf8", env: env() });
  expectSpawnExit(
    { exitCode: r.status, stdout: r.stdout, stderr: r.stderr },
    0,
    `git ${args.join(" ")}`,
  );
  return r.stdout;
}

function commitFile(file: string, content: string, message: string): void {
  const path = join(repo, file);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
  git("add", file);
  git("commit", "-q", "-m", message);
}

function commitLines(file: string, lines: number, message: string): void {
  commitFile(
    file,
    Array.from({ length: lines }, (_, i) => `line ${i}`).join("\n") + "\n",
    message,
  );
}

function makeIssue(overrides: Partial<Issue>): Issue {
  return {
    id: overrides.identifier ?? "id",
    identifier: overrides.identifier ?? "ENG-1",
    title: overrides.title ?? "Issue",
    description: "",
    updatedAt: "2026-01-01T00:00:00.000Z",
    archivedAt: null,
    state: { name: "Done", type: "completed" },
    labels: overrides.labels ?? [],
    type: overrides.type ?? null,
    size: overrides.size ?? null,
    priority: 2,
    nativeType: overrides.nativeType ?? null,
    parent: null,
    children: [],
    isEpic: false,
    assignee: null,
    project: null,
    url: "https://example.invalid/issue",
  };
}

function fakeTracker(
  handler: (key: string, signal?: AbortSignal) => Promise<Issue | null>,
): Tracker {
  return { getIssue: handler } as unknown as Tracker;
}

async function runInProcess(
  argv: string[],
  tracker?: Tracker,
): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const policy = parsePrPolicy({
    pull_requests: {
      size_budget: 20,
      size_ranges: [
        { size: "xs", min: 1, max: 10 },
        { size: "small", min: 11, max: 100 },
      ],
    },
  });
  const code = await sizeDistributionMain(argv, {
    root: repo,
    policy,
    link: { keys: teamKeys("ENG"), repository: null },
    ...(tracker ? { openTracker: () => tracker } : {}),
    out: (line) => {
      stdout += line + "\n";
    },
    err: (line) => {
      stderr += line + "\n";
    },
  });
  return { code, stdout, stderr };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "size-distribution-"));
  repo = join(dir, "repo");
  overlayFile = join(dir, "overlay.yaml");
  mkdirSync(repo);
  writeFileSync(
    join(dir, "gitconfig"),
    "[user]\n  name = t\n  email = t@example.com\n[init]\n  defaultBranch = main\n",
  );
  writeFileSync(
    overlayFile,
    [
      "issue_tracker:",
      "  adapter: linear",
      "  team: ENG",
      "pull_requests:",
      "  size_budget: 20",
      "  size_ranges:",
      "    - { size: xs, min: 1, max: 10 }",
      "    - { size: small, min: 11, max: 100 }",
      "",
    ].join("\n"),
  );
  git("init", "-q");
  commitLines("base.txt", 1, "feat: base");
  // Ordinary squash PR with a rename + edit and an excluded vendored endpoint.
  commitLines("src/a.ts", 5, "feat: small fix (#2)\n\nFixes ENG-1");
  // Real two-parent merge commit bringing in 50 authored lines + 30 vendor lines.
  git("switch", "-q", "-c", "feat-merge");
  commitLines("src/b.ts", 50, "fix: branch change");
  commitLines("vendor/dep.js", 30, "chore: vendor dep");
  git("switch", "-q", "main");
  commitLines("other.txt", 1, "chore: advance main");
  git(
    "merge",
    "-q",
    "--no-ff",
    "feat-merge",
    "-m",
    "Merge pull request #3 from org/feat-merge\n\nCloses ENG-10",
  );
  git("update-ref", "refs/remotes/origin/main", "HEAD");
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("size-distribution.ts", () => {
  it("measures squash and two-parent merges via the tracker adapter and reports native types", async () => {
    const seen: string[] = [];
    const tracker = fakeTracker(async (key) => {
      seen.push(key);
      if (key === "ENG-1")
        return makeIssue({
          identifier: "ENG-1",
          size: "xs",
          nativeType: "Bug",
        });
      if (key === "ENG-10")
        return makeIssue({
          identifier: "ENG-10",
          size: "small",
          type: "feature",
        });
      return null;
    });
    const r = await runInProcess(
      ["--days", "90", "--budget", "20", "--json"],
      tracker,
    );
    expect(r.code).toBe(0);
    expect(seen).toEqual(["ENG-1", "ENG-10"]);
    const report = JSON.parse(r.stdout);
    expect(report.source).toBe("git-subject-heuristic");
    expect(report.total).toBe(2);
    expect(report.rangesUsable).toBe(true);
    expect(report.coverage.measured).toBe(2);
    expect(report.coverage.sized).toBe(2);
    expect(
      report.groups.map(
        (g: {
          size: string;
          workType: string;
          count: number;
          median: number;
        }) => [g.size, g.workType, g.count, g.median],
      ),
    ).toEqual([
      ["xs", "bug", 1, 5],
      ["small", "feature", 1, 50],
    ]);
    expect(report.ranges).toEqual([
      { size: "xs", min: 5, max: 5 },
      { size: "small", min: 50, max: 50 },
    ]);
  });

  it("continues after a missing issue, suppresses YAML with --no-enrich, and stops on unavailable transport", async () => {
    const rNoEnrich = await runInProcess(["--days", "90", "--no-enrich"]);
    expect(rNoEnrich.code).toBe(0);
    expect(rNoEnrich.stdout).toContain("suppressed");
    expect(rNoEnrich.stdout).not.toContain("size_ranges: []");

    const trackerMissing = fakeTracker(async (key) => {
      if (key === "ENG-1") return null;
      return makeIssue({ identifier: key, size: "small", type: "feature" });
    });
    const rPartial = await runInProcess(
      ["--days", "90", "--budget", "20", "--json"],
      trackerMissing,
    );
    expect(rPartial.code).toBe(0);
    const partial = JSON.parse(rPartial.stdout);
    expect(partial.coverage.missingIssues).toBe(1);
    expect(partial.coverage.enriched).toBe(1);
    expect(partial.rangesNote).toContain("partial estimate");

    let calls = 0;
    const trackerDown = fakeTracker(async () => {
      calls += 1;
      throw new FacetReadStopped("offline");
    });
    const rDown = await runInProcess(["--days", "90", "--json"], trackerDown);
    expect(rDown.code).toBe(0);
    expect(calls).toBe(1);
    const down = JSON.parse(rDown.stdout);
    expect(down.rangesUsable).toBe(false);
    expect(down.coverage.skippedIssues).toBe(1);
  });

  it("rejects unsafe integers, conflicting windows, and invalid dates, and runs via CLI with expectSpawnExit", () => {
    const r = spawnSync(
      process.execPath,
      [SCRIPT, "--days", "90", "--no-enrich", "--json"],
      { cwd: repo, encoding: "utf8", env: env() },
    );
    expectSpawnExit(
      { exitCode: r.status, stdout: r.stdout, stderr: r.stderr },
      0,
    );
    const parsed = JSON.parse(r.stdout);
    expect(parsed.total).toBe(2);
    expect(parsed.rangesUsable).toBe(false);

    for (const badArgs of [
      ["--budget", "999999999999999999999999999999"],
      ["--all", "--days", "30"],
      ["--days", "30", "--since", "2026-01-01"],
      ["--since", "not-a-date"],
      ["--since", "2026-02-01", "--until", "2026-01-01"],
    ]) {
      const bad = spawnSync(process.execPath, [SCRIPT, ...badArgs], {
        cwd: repo,
        encoding: "utf8",
        env: env(),
      });
      expectSpawnExit(
        { exitCode: bad.status, stdout: bad.stdout, stderr: bad.stderr },
        2,
      );
    }
  });

  it("applies --limit after matching PR subjects and discloses truncation", async () => {
    const r = await runInProcess([
      "--ref",
      "refs/remotes/origin/main",
      "--all",
      "--limit",
      "1",
      "--no-enrich",
      "--json",
    ]);
    expect(r.code).toBe(0);
    const report = JSON.parse(r.stdout);
    expect(report.total).toBe(1);
    expect(report.truncated).toBe(true);
  });
});
