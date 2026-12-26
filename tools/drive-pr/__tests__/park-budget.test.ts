/**
 * `drive-state.ts park-budget` through the real CLI: it records a park only
 * for a changed-line count it measured in the local repository, and refuses
 * one it cannot verify there.
 */
import { afterAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SIZE_BUDGET_CLASS,
  sizeBudgetKey,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/budget-decision.ts";
import { freshState } from "../../../packages/harness/src/skills/drive-pr/lib/state/schema.ts";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  SCRIPTS,
  binDir,
  gitCleanEnv,
  probeIn,
  useDrivePrSuite,
  writeFixture,
} from "./drive-pr-harness.ts";
import { writeState } from "./state-rows.ts";

useDrivePrSuite();

// Each case builds a repository and spawns the real CLIs; a CPU-starved
// runner can take these past the suite's per-test default.
setDefaultTimeout(120_000);

const scratch = mkdtempSync(join(tmpdir(), "park-budget-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const OVERLAY = `${readFileSync(
  join(import.meta.dir, "fixtures", "overlay.yaml"),
  "utf8",
)}\npull_requests:\n  size_budget: 200\n`;

const ABSENT = "d".repeat(40);

/** A repository whose `head` adds 250 authored lines over `base`. */
function makeRepo(overlay = OVERLAY) {
  const repo = mkdtempSync(join(scratch, "repo-"));
  const git = (args: string[], date = "2026-01-01T00:00:00Z"): string => {
    const r = spawnSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args],
      {
        cwd: repo,
        env: {
          ...gitCleanEnv(),
          GIT_AUTHOR_DATE: date,
          GIT_COMMITTER_DATE: date,
        },
        encoding: "utf8",
      },
    );
    expectSpawnExit({ ...r, exitCode: r.status ?? 1 }, 0);
    return r.stdout.trim();
  };
  const commit = (message: string, date: string): string => {
    git(["add", "."], date);
    git(["commit", "-q", "-m", message], date);
    return git(["rev-parse", "HEAD"]);
  };
  git(["init", "-q", "-b", "main"]);
  mkdirSync(join(repo, ".config"));
  writeFileSync(join(repo, ".config", "jig.yaml"), overlay);
  const base = commit("base", "2026-01-01T00:00:00Z");
  writeFileSync(join(repo, "authored.ts"), "export {};\n".repeat(250));
  const head = commit("grow", "2026-01-01T03:00:00Z");
  return { repo, base, head };
}

/** The pull request as the forge reports it, with round 1 counted. */
function openPull(repo: string, base: string, head: string) {
  const fx = writeFixture(
    { head, base, createdAt: "2026-01-01T02:00:00Z", threads: [] },
    repo,
  );
  writeFileSync(join(fx.dir, "timeline.json"), JSON.stringify([]));
  const state = freshState(999);
  state.rounds = 1;
  writeState(fx.stateDir, "999", state);
  const run = (...args: string[]) => {
    const r = spawnSync(
      process.execPath,
      [join(SCRIPTS, "drive-state.ts"), ...args],
      {
        cwd: repo,
        env: {
          ...gitCleanEnv(),
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          DRIVE_PR_STATE_DIR: fx.stateDir,
          DRIVE_PR_FIXTURES: fx.dir,
          JIG_OVERLAY: join(repo, ".config", "jig.yaml"),
          JIG__dispatch__person: "maintainer",
        },
        encoding: "utf8",
      },
    );
    return { exitCode: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
  };
  const park = (lines: number) =>
    run(
      ...["park-budget", "999", "--round", "1", "--head", head],
      ...["--changed-lines", String(lines), "--budget", "200"],
    );
  const parked = () => {
    const get = run("get", "999");
    expectSpawnExit(get, 0);
    return (
      JSON.parse(get.stdout) as {
        parked: Array<{ key: string; class?: string; reason?: string }>;
      }
    ).parked;
  };
  return { ...fx, park, parked };
}

describe("drive-state park-budget", () => {
  it("records the park for a measured count without stdin JSON", () => {
    const { repo, base, head } = makeRepo();
    const pull = openPull(repo, base, head);
    expectSpawnExit(pull.park(250), 0);
    const row = pull.parked().find((p) => p.key === sizeBudgetKey(1));
    expect(row?.class).toBe(SIZE_BUDGET_CLASS);
    expect(row?.reason).toContain(head);
  });

  for (const missing of ["base", "head"] as const) {
    it(`refuses the count when the ${missing} commit is not in the checkout`, () => {
      const { repo, base, head } = makeRepo();
      const shas = { base, head, [missing]: ABSENT };
      const pull = openPull(repo, shas.base, shas.head);
      const park = pull.park(250);
      expectSpawnExit(park, 1);
      expect(park.stderr).toContain("refusing to park an unverified");
      expect(pull.parked()).toEqual([]);
    });
  }

  it("refuses the park, as the gate withholds convergence, when base size exclusions cannot be read", async () => {
    const { repo, base, head } = makeRepo(
      OVERLAY.replace(
        "drive:\n",
        "drive:\n  change_areas_catalog: .config/missing-catalog.yaml\n",
      ),
    );
    const pull = openPull(repo, base, head);
    const result = await probeIn(
      pull.dir,
      pull.stateDir,
      head,
      ["--no-count"],
      {
        cwd: repo,
        env: { JIG_OVERLAY: join(repo, ".config", "jig.yaml") },
      },
    );
    expectSpawnExit(
      {
        exitCode: result.exitCode,
        stdout: JSON.stringify(result.json),
        stderr: result.stderr,
      },
      1,
    );
    expect(result.json.state).toBe("INDETERMINATE");
    expect(result.json.sizeBudget).toBeNull();
    expect(result.stderr).toContain("could not be read for size exclusions");

    const park = pull.park(250);
    expectSpawnExit(park, 1);
    expect(park.stderr).toContain("refusing to park an unverified");
    expect(pull.parked()).toEqual([]);
  });
});
