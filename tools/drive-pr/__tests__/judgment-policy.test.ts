import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  publishScratchBase,
  scratchPolicyCommit,
} from "./scratch-policy-commit.ts";
import { PASS_NOOP, runDriveIn } from "./drive-loop-harness.ts";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  gitCleanEnv,
  makeScratchRepo,
  probeIn,
  REPO_ROOT,
  REVIEWER_RUN,
  useDrivePrSuite,
  writeFixture,
} from "./drive-pr-harness.ts";

useDrivePrSuite();

const BASE = {
  review: {
    reviewer_app: REVIEWER_RUN.app,
    reviewer_check_pattern: "^Posting review$",
  },
  ci: { required_checks: ["gates"], hold_label: "ci:hold" },
  drive: {
    max_total_rounds: 4,
    max_wall_clock_hours: 2,
    validation_plan_command: "base-plan",
    change_areas_catalog: "base-areas.yaml",
  },
  gates: { command: "base-check" },
};
const HEAD = {
  review: {},
  ci: { required_checks: [] },
  drive: {
    max_total_rounds: 40,
    max_wall_clock_hours: 20,
    validation_plan_command: "head-plan",
    change_areas_catalog: "head-areas.yaml",
  },
  gates: { command: "head-check" },
};

function fixture(name: string, baseText = JSON.stringify(BASE)) {
  const { dir } = makeScratchRepo(name);
  const env = { ...gitCleanEnv(), JIG_OVERLAY: "", JIG_USER_LAYER: "off" };
  const git = (...args: string[]) => {
    const run = Bun.spawnSync(["git", ...args], {
      cwd: dir,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const output = {
      exitCode: run.exitCode,
      stdout: run.stdout.toString(),
      stderr: run.stderr.toString(),
    };
    expectSpawnExit(output, 0, `git ${args.join(" ")}`);
    return output.stdout.trim();
  };
  mkdirSync(join(dir, ".config"), { recursive: true });
  const config = join(dir, ".config", "jig.yaml");
  writeFileSync(config, baseText);
  git("add", ".config/jig.yaml");
  git("commit", "-qm", "base policy");
  const base = git("rev-parse", "HEAD");
  git("switch", "-qc", "feature");
  writeFileSync(config, JSON.stringify(HEAD));
  git("commit", "-qam", "branch policy");
  const head = git("rev-parse", "HEAD");
  return { dir, base, head, env, git };
}

const readings = [
  ["review.reviewer_app", "o.reviewerApp()", BASE.review.reviewer_app, ""],
  [
    "review.reviewer_check_pattern",
    "o.reviewerCheckPattern()",
    "^Posting review$",
    "^ai[ _-]?review(\\s*\\(.+\\))?$",
  ],
  ["ci.required_checks", "o.requiredChecksSetting()", ["gates"], []],
  ["ci.hold_label", "o.ciHoldLabelSetting() ?? null", "ci:hold", null],
  ["drive.max_total_rounds", "c.maxTotalRoundsSetting().value", 4, 40],
  ["drive.max_wall_clock_hours", "c.maxWallClockHoursSetting()?.value", 2, 20],
  ["gates.command", "o.gatesCommand()", "base-check", "head-check"],
  [
    "drive.validation_plan_command",
    "o.validationPlanCommand()",
    "base-plan",
    "head-plan",
  ],
  [
    "drive.change_areas_catalog",
    "o.changeAreasCatalogPath('.')",
    "base-areas.yaml",
    "head-areas.yaml",
  ],
] as const;

function read(
  repo: ReturnType<typeof fixture>,
  expression: string,
  env: Record<string, string>,
): unknown {
  const overlay = join(REPO_ROOT, "plugin/shared/drive/overlay.ts");
  const circuit = join(
    REPO_ROOT,
    "packages/harness/src/skills/drive-pr/lib/circuit-settings.ts",
  );
  const run = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      `const o = await import(${JSON.stringify(overlay)});
     const c = await import(${JSON.stringify(circuit)});
     console.log(JSON.stringify(${expression}));`,
    ],
    {
      cwd: repo.dir,
      env: { ...repo.env, ...env },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const output = {
    exitCode: run.exitCode,
    stdout: run.stdout.toString(),
    stderr: run.stderr.toString(),
  };
  expectSpawnExit(output, 0);
  return JSON.parse(output.stdout);
}

for (const [field, expression, fromBase, fromHead] of readings) {
  test(`a drive pass reads ${field} from the base`, () => {
    const repo = fixture("pass-" + field);
    expect(
      read(repo, expression, {
        DRIVE_PR_TARGET: "999",
        DRIVE_PR_POLICY_BASE: repo.base,
      }),
    ).toEqual(fromBase);
  });

  test(`a stacked pull request reads ${field} from the integration branch`, () => {
    const repo = fixture("stacked-" + field);
    expect(
      read(repo, expression, {
        DRIVE_PR_TARGET: "999",
        DRIVE_PR_POLICY_BASE: repo.head,
        DRIVE_PR_POLICY_BOUND: repo.base,
      }),
    ).toEqual(fromBase);
  });

  test(`an interactive session reads ${field} from the checkout`, () => {
    const repo = fixture("interactive-" + field);
    expect(read(repo, expression, {})).toEqual(fromHead);
  });
}

test("a drive pass still honours environment overrides above the base", () => {
  const repo = fixture("env-override");
  expect(
    read(repo, "o.requiredChecksSetting()", {
      DRIVE_PR_TARGET: "999",
      DRIVE_PR_POLICY_BASE: repo.base,
      JIG__CI__REQUIRED_CHECKS: '["run-override"]',
    }),
  ).toEqual(["run-override"]);
});

test("a stacked pull request whose integration branch cannot be read is refused", () => {
  const repo = fixture("stacked-unreadable");
  expect(
    read(
      repo,
      "(() => { try { return o.requiredChecksSetting(); } catch (e) { return e.message; } })()",
      {
        DRIVE_PR_TARGET: "999",
        DRIVE_PR_POLICY_BASE: repo.head,
        DRIVE_PR_POLICY_BOUND: "f".repeat(40),
      },
    ),
  ).toContain("cannot read the integration branch's configuration");
});

test("the base and user file keep their layer order during a drive", () => {
  const repo = fixture("user-layer");
  const userDir = join(repo.dir, "user");
  mkdirSync(userDir);
  writeFileSync(
    join(userDir, "jig.yaml"),
    JSON.stringify({
      review: {
        reviewer_app: "user-reviewer",
        reviewer_evidence: "review_object",
      },
    }),
  );
  expect(
    read(repo, "[o.reviewerApp(), o.reviewerEvidence()]", {
      DRIVE_PR_TARGET: "999",
      DRIVE_PR_POLICY_BASE: repo.base,
      JIG_HOME: userDir,
      JIG_USER_LAYER: "",
    }),
  ).toEqual([BASE.review.reviewer_app, "review_object"]);
});

for (const [label, reviewed, checks, expectedExit, stacked] of [
  ["reviewer and CI missing", false, false, 4, false],
  ["required CI missing", true, false, 4, false],
  ["reviewer and required CI present", true, true, 0, false],
  // The layer below proposes the same empty policy as the pull request.
  ["reviewer and CI missing above a lower layer", false, false, 4, true],
  ["required CI missing above a lower layer", true, false, 4, true],
  ["both present above a lower layer", true, true, 0, true],
] as const) {
  test(`the driver reaches exit ${expectedExit} with ${label}`, async () => {
    const repo = fixture("driver-" + label);
    const { dir, stateDir } = writeFixture(
      {
        head: repo.head,
        base: repo.base,
        headRefName: "feature",
        threads: [],
        reviewedSha: reviewed ? repo.head : null,
        withoutRequiredSuccess: true,
        checkRuns: [
          ...(reviewed ? [{ ...REVIEWER_RUN, name: "Posting review" }] : []),
          {
            ...REVIEWER_RUN,
            name: checks ? "gates" : "other",
            app: "github-actions",
            conclusion: "success",
            started: "2026-09-10T10:01:00Z",
          },
        ],
      },
      repo.dir,
    );
    writeFileSync(
      join(dir, "workflow-runs.json"),
      JSON.stringify({
        workflow_runs: [
          {
            id: 32,
            check_suite_id: 33,
            run_attempt: 1,
            workflow_id: 34,
            head_sha: repo.head,
            status: "completed",
            conclusion: "success",
            event: "pull_request",
            created_at: "2026-09-10T10:00:00Z",
          },
        ],
      }),
    );
    const extraBinDir = join(dir, "bin");
    mkdirSync(extraBinDir);
    publishScratchBase(repo.dir, repo.env, {
      bin: extraBinDir,
      url: "https://github.com/example-org/example-repo",
      // The stand-in pull request targets develop: the layer below, or the
      // integration branch itself.
      branches: stacked
        ? {
            main: repo.base,
            develop: scratchPolicyCommit(
              repo.dir,
              repo.env,
              JSON.stringify(HEAD),
            ),
          }
        : { develop: repo.base },
    });
    const result = await runDriveIn(
      dir,
      stateDir,
      [
        "--no-head-sync",
        "--timeout",
        "5",
        "--interval",
        "5",
        "--",
        ...PASS_NOOP,
      ],
      repo.dir,
      {
        extraBinDir,
        realPolicy: true,
        env: {
          JIG_OVERLAY: "",
          JIG_USER_LAYER: "off",
          DRIVE_PR_BASE_BRANCH: stacked ? "main" : "develop",
          DRIVE_PR_FINAL_CI_WITNESS_POLLS: "1",
        },
      },
    );
    expectSpawnExit({ ...result, stdout: null }, expectedExit);
    if (!reviewed) expect(result.stderr).toContain("AWAITING_REVIEWER");
    if (reviewed && !checks)
      expect(result.stderr).toContain("required-check witness");
    expect(
      result.stderr.match(/settings changed by this pull request/g),
    ).toHaveLength(1);
    expect(result.stderr).toContain("review.reviewer_app");
    expect(result.stderr).toContain("ci.required_checks");
  });
}

for (const [label, baseText, missing, reason] of [
  ["unreadable", undefined, true, "git ls-tree"],
  ["invalid YAML", "review: [", false, "could not be parsed"],
  [
    "invalid setting",
    '{"ci":{"required_checks":false}}',
    false,
    "ci.required_checks",
  ],
] as const) {
  test(`the drive stops when its base policy is ${label}`, async () => {
    const repo = fixture("invalid-" + label, baseText);
    const { dir, stateDir } = writeFixture({
      head: repo.head,
      threads: [],
      checkRuns: [],
    });
    const result = await probeIn(dir, stateDir, repo.head, [], {
      cwd: repo.dir,
      reconcile: false,
      env: {
        JIG_OVERLAY: "",
        JIG_USER_LAYER: "off",
        DRIVE_PR_TARGET: "999",
        DRIVE_PR_POLICY_BASE: missing ? "f".repeat(40) : repo.base,
        DRIVE_PR_CHURN_ROUNDS: "0",
      },
    });
    expectSpawnExit({ ...result, stdout: JSON.stringify(result.json) }, 1);
    expect(result.stderr + JSON.stringify(result.json)).toContain(reason);
  });
}
