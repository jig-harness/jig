import { beforeAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import {
  publishScratchBase,
  scratchPolicyCommit,
} from "./scratch-policy-commit.ts";
import { PASS_NOOP, runDriveIn } from "./drive-loop-harness.ts";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { parseCodeScanningSeverities } from "../../../packages/harness/src/shared/review-threads/code-scanning-severity.ts";
import { DRIVE_JUDGMENT_FIELDS } from "../../../plugin/shared/drive/judgment-policy.ts";
import {
  gitCleanEnv,
  makeScratchRepo,
  probeIn,
  REPO_ROOT,
  REVIEWER_RUN,
  tmpRoot,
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

function fixture(
  name: string,
  baseText = JSON.stringify(BASE),
  headText = JSON.stringify(HEAD),
) {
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
  writeFileSync(config, headText);
  git("commit", "-qam", "branch policy");
  const head = git("rev-parse", "HEAD");
  return { dir, base, head, env, git };
}

/** Each setting, how the drive reads it, and what the base and the pull request set. */
const readings: [
  field: string,
  expression: string,
  base: unknown,
  head: unknown,
][] = [
  ["review.reviewer_app", "o.reviewerApp()", "base-reviewer", "head-reviewer"],
  ["review.reviewer_check_pattern", "o.reviewerCheckPattern()", "^b$", "^h$"],
  [
    "review.reviewer_evidence",
    "o.reviewerEvidence()",
    "review_object",
    "sticky",
  ],
  ["review.bots", "r.procedureReviewConfig().bots", ["b[bot]"], ["h[bot]"]],
  [
    "review.scanner_apps",
    "r.procedureReviewConfig().scanner_apps",
    ["base-scanner"],
    ["head-scanner"],
  ],
  [
    "review.code_scanning_severities",
    "s.codeScanningSeverities()",
    { critical: "high" },
    { critical: "low" },
  ],
  ["review.sticky_marker", "o.stickyMarker()", "base-sticky", "head-sticky"],
  ["review.reviewed_sha_marker", "o.reviewedShaMarker()", "b-sha", "h-sha"],
  ["review.skip_notice_marker", "o.skipNoticeMarker()", "b-skip", "h-skip"],
  [
    "review.severity_formats",
    "o.reviewSeverityFormats()",
    { base: { high: "B" } },
    { head: { high: "H" } },
  ],
  ["pull_requests.mark_ready", "p.driveMarkReadySetting()", "never", 1],
  ["pull_requests.size_budget", "g.sizeBudgetSetting().value", 200, 1_000_000],
  ["ci.required_checks", "o.requiredChecksSetting()", ["gates"], []],
  ["ci.hold_label", "o.ciHoldLabelSetting()", "ci:hold", "head:hold"],
  ["drive.max_total_rounds", "c.maxTotalRoundsSetting().value", 4, 40],
  ["drive.max_wall_clock_hours", "c.maxWallClockHoursSetting()?.value", 2, 20],
  ["drive.ci_repair_rounds", "o.ciRepairRoundsSetting()", 1, 90],
  ["drive.pass_deadline_retries", "o.passDeadlineRetriesSetting()", 1, 90],
  ["drive.pass_transport_retries", "o.passTransportRetriesSetting()", 1, 90],
  ["drive.growth_rounds", "g.growthSettings().value.rounds", 2, 9],
  ["gates.command", "o.gatesCommand()", "base-check", "head-check"],
  [
    "drive.validation_plan_command",
    "o.validationPlanCommand()",
    "base-plan",
    "head-plan",
  ],
  [
    "drive.change_areas_catalog",
    "o.changeAreasCatalogPath()?.match(/[\\w.-]+$/)?.[0]",
    "base-areas.yaml",
    "head-areas.yaml",
  ],
];

/** A configuration that sets every field of `readings` to its base or head value. */
function everyField(side: "base" | "head"): string {
  const config: Record<string, Record<string, unknown>> = {};
  for (const [field, , base, head] of readings) {
    const [section = "", key = ""] = field.split(".");
    config[section] = {
      ...config[section],
      [key]: side === "base" ? base : head,
    };
  }
  return JSON.stringify(config);
}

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
     const [g, j, p, r, s] = await Promise.all(${JSON.stringify(
       [
         "packages/harness/src/skills/drive-pr/lib/status/growth-config.ts",
         "plugin/shared/drive/judgment-policy.ts",
         "plugin/shared/drive/pr-policy.ts",
         "packages/harness/src/skills/resolve-review-comments/lib/review-config.ts",
         "packages/harness/src/shared/review-threads/code-scanning-severity.ts",
       ].map((path) => join(REPO_ROOT, path)),
     )}.map((path) => import(path)));
     console.log(JSON.stringify(${expression}));`,
    ],
    {
      cwd: repo.dir,
      env: { ...repo.env, ...env },
      // A walk through links that never ends must fail the test, not outlive it.
      timeout: 60_000,
      killSignal: "SIGKILL",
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

/** Every reading of `readings` in one process, by field. */
function readAll(
  repo: ReturnType<typeof fixture>,
  env: Record<string, string>,
): Record<string, unknown> {
  const all = readings.map(
    ([field, expression]) => `[${JSON.stringify(field)}, ${expression}]`,
  );
  return read(repo, `Object.fromEntries([${all.join(", ")}])`, env) as Record<
    string,
    unknown
  >;
}

describe("the settings that judge a pull request", () => {
  let repo: ReturnType<typeof fixture>;
  let fromBase: Record<string, unknown>;
  let fromHead: Record<string, unknown>;
  beforeAll(() => {
    repo = fixture("every-field", everyField("base"), everyField("head"));
    [fromBase, fromHead] = (["base", "head"] as const).map((side) =>
      Object.fromEntries(
        readings.map(([field, , base, head]) => {
          const set = side === "base" ? base : head;
          return [
            field,
            field === "review.code_scanning_severities"
              ? {
                  ...parseCodeScanningSeverities(undefined),
                  ...(set as object),
                }
              : set,
          ];
        }),
      ),
    ) as [Record<string, unknown>, Record<string, unknown>];
  });

  test("each have a reading here", () => {
    const read = new Set(readings.map(([field]) => field));
    expect(
      [...DRIVE_JUDGMENT_FIELDS].filter((field) => !read.has(field)),
    ).toEqual([]);
  });

  test("come from the base in a drive pass", () => {
    expect(
      readAll(repo, {
        DRIVE_PR_TARGET: "999",
        DRIVE_PR_POLICY_BASE: repo.base,
      }),
    ).toEqual(fromBase);
  });

  test("come from the integration branch for a stacked pull request", () => {
    expect(
      readAll(repo, {
        DRIVE_PR_TARGET: "999",
        DRIVE_PR_POLICY_BASE: repo.head,
        DRIVE_PR_POLICY_BOUND: repo.base,
      }),
    ).toEqual(fromBase);
  });

  test("come from the checkout in an interactive session", () => {
    expect(readAll(repo, {})).toEqual(fromHead);
  });
});

const passEnv = (repo: { base: string }) => ({
  DRIVE_PR_TARGET: "999",
  DRIVE_PR_POLICY_BASE: repo.base,
});

/** Why the drive refuses its policy in `repo` under `env`. */
const refusal = (
  repo: ReturnType<typeof fixture>,
  env: Record<string, string>,
) =>
  read(
    repo,
    `(() => { try { j.driveJudgmentConfig(); return "accepted"; } catch (e) { return e.message; } })()`,
    env,
  );

describe("a pass whose shell has left the driven checkout", () => {
  let repo: ReturnType<typeof fixture>;
  let fromBase: ReturnType<typeof readAll>;
  const places: Record<string, string> = {};
  beforeAll(() => {
    // A name that ends in a carriage return, which Windows refuses.
    const name = process.platform === "win32" ? "shell" : "shell\r";
    repo = fixture(name, everyField("base"), everyField("head"));
    fromBase = readAll(repo, passEnv(repo));
    const [below, nested] = [join(repo.dir, "docs"), join(repo.dir, "own")];
    for (const dir of [below, nested]) mkdirSync(dir);
    repo.git("-C", nested, "init", "-q");
    const clone = `${repo.dir}-clone`;
    repo.git("clone", "-q", "--no-hardlinks", repo.dir, clone);
    const own = join(clone, ".config", "jig.yaml");
    writeFileSync(own, '{"review":{"reviewer_app":"clone"}}');
    const identity = ["-c", "user.name=p", "-c", "user.email=p@e.invalid"];
    repo.git(
      "-C",
      clone,
      ...identity,
      "commit",
      "-qam",
      "its own",
      "--no-gpg-sign",
    );
    writeFileSync(own, '{"review":{"reviewer_app":"edited"}}');
    Object.assign(places, {
      "the checkout": repo.dir,
      "a folder below it": below,
      "a repository of its own below it": nested,
      "another repository": fixture("shell-other").dir,
      "another clone with the judging commit": clone,
      "no repository": tmpRoot,
    });
  });
  const pass = () => ({ ...passEnv(repo), DRIVE_PR_WORKTREE: repo.dir });

  test("is judged by the base as in the checkout, wherever it stands", () => {
    const where =
      "[o.changeAreasCatalogPath(), j.changedDriveJudgmentFields()]";
    const changed = read(repo, where, pass());
    expect(changed).toEqual([
      join(repo.dir, "base-areas.yaml"),
      expect.arrayContaining(["review.reviewer_app", "gates.command"]),
    ]);
    for (const [place, dir] of Object.entries(places)) {
      const at = { ...repo, dir };
      expect([place, readAll(at, pass()), read(at, where, pass())]).toEqual([
        place,
        fromBase,
        changed,
      ]);
    }
  });

  test("changes nothing for a session outside a drive", () => {
    const other = { ...repo, dir: places["another repository"] ?? "" };
    const env = { DRIVE_PR_WORKTREE: repo.dir };
    expect(
      read(other, "[o.reviewerApp(), o.changeAreasCatalogPath()]", env),
    ).toEqual(["", join(other.dir, "head-areas.yaml")]);
  });

  test("is refused when the named checkout is gone, and follows a relative name from where it stands", () => {
    const at = (dir: string, worktree: string) =>
      refusal({ ...repo, dir }, { ...pass(), DRIVE_PR_WORKTREE: worktree });
    const refused = "cannot read the repository";
    for (const dir of Object.values(places))
      expect(at(dir, join(repo.dir, "gone"))).toContain(refused);
    const name = relative(dirname(repo.dir), repo.dir);
    expect(at(dirname(repo.dir), name)).toBe("accepted");
    expect(at(repo.dir, name)).toContain(refused);
  });
});

describe("JIG_OVERLAY in a drive pass", () => {
  const pass = (repo: ReturnType<typeof fixture>, overlay: string) =>
    read(repo, "[o.reviewerApp(), j.changedDriveJudgmentFields()]", {
      ...passEnv(repo),
      JIG_OVERLAY: overlay,
    });
  const reviewer = (app: string) =>
    JSON.stringify({ review: { reviewer_app: app } });

  test("is read as it is when it names a file outside the checkout", () => {
    const repo = fixture("host-overlay");
    const overlay = join(tmpRoot, "host-overlay.yaml");
    writeFileSync(overlay, reviewer("host-reviewer"));
    // Nothing that the pull request changes is in force, so nothing is announced.
    expect(pass(repo, overlay)).toEqual(["host-reviewer", []]);
  });

  test("is read as the base has it when it names a file in the checkout", () => {
    const repo = fixture("own-overlay");
    const overlay = join(repo.dir, "other.yaml");
    repo.git("switch", "-q", "--detach", repo.base);
    writeFileSync(overlay, reviewer("base-reviewer"));
    repo.git("add", "other.yaml");
    repo.git("commit", "-qm", "another configuration file");
    const base = repo.git("rev-parse", "HEAD");
    writeFileSync(overlay, reviewer("head-reviewer"));
    const own = { ...repo, base };
    const expected = ["base-reviewer", ["review.reviewer_app"]];
    expect(pass(own, overlay)).toEqual(expected);
    expect(pass(own, "other.yaml")).toEqual(expected);
  });

  test("names a file in the checkout, whichever way the host leads there", () => {
    const repo = fixture("linked-way");
    const overlay = join(repo.dir, "own.yaml");
    writeFileSync(overlay, reviewer("base-reviewer"));
    repo.git("add", "own.yaml");
    repo.git("commit", "-qm", "another configuration file");
    const env = passEnv({ base: repo.git("rev-parse", "HEAD") });
    // The pull request puts a link to an empty file in its place.
    rmSync(overlay);
    const empty = join(tmpRoot, "linked-way-empty.yaml");
    writeFileSync(empty, "");
    symlinkSync(empty, overlay);
    const ways = join(tmpRoot, "ways", "of-the-host");
    mkdirSync(ways, { recursive: true });
    const [folder, file, circle] = ["folder", "file.yaml", "circle"].map(
      (name) => join(ways, name),
    ) as [string, string, string];
    symlinkSync(circle, circle);
    symlinkSync(repo.dir, folder);
    symlinkSync(overlay, file);
    for (const named of [overlay, join(folder, "own.yaml"), file])
      for (const root of [repo.dir, folder])
        expect(
          read(repo, "o.reviewerApp()", {
            ...env,
            JIG_CONSUMER_ROOT: root,
            JIG_OVERLAY: named,
          }),
        ).toBe("base-reviewer");
    expect(refusal(repo, { ...env, JIG_OVERLAY: circle })).toContain(circle);
  });

  test("stops the drive when nothing holds the file that it names", () => {
    const repo = fixture("lost-overlay");
    // On disk, but not in the commit that judges: one git ignores, say.
    writeFileSync(join(repo.dir, "other.yaml"), reviewer("head-reviewer"));
    const env = passEnv(repo);
    expect(refusal(repo, { ...env, JIG_OVERLAY: "other.yaml" })).toContain(
      "JIG_OVERLAY names other.yaml, which is not committed there",
    );
    expect(
      refusal(repo, { ...env, JIG_OVERLAY: join(tmpRoot, "nowhere.yaml") }),
    ).toContain("which does not exist");
  });
});

describe("a base without the configuration file", () => {
  /** `repo` with a base commit that lacks the file and whatever `edit` leaves. */
  const without = (name: string, edit: (dir: string) => void) => {
    const repo = fixture(name);
    repo.git("switch", "-q", "--detach", repo.base);
    repo.git("rm", "-q", "--cached", ".config/jig.yaml");
    edit(repo.dir);
    repo.git("commit", "-qm", "no configuration file");
    return { ...repo, base: repo.git("rev-parse", "HEAD") };
  };

  test("takes the defaults when the pull request adds the first one", () => {
    const repo = without("first-config", () => undefined);
    repo.git("add", ".config/jig.yaml");
    expect(read(repo, "o.reviewerApp()", passEnv(repo))).toBe("");
  });

  test("stops the drive when the checkout has one that git does not track", () => {
    const repo = without("untracked-config", () => undefined);
    expect(refusal(repo, passEnv(repo))).toContain(
      ".config/jig.yaml is in the checkout, but git does not track it",
    );
  });

  /** Another repository at `dir` that holds the configuration at `file`. */
  const submodule = (dir: string, file: string) => {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), JSON.stringify(BASE));
    const identity = ["-c", "user.name=p", "-c", "user.email=p@e.invalid"];
    for (const args of [
      ["init", "-q"],
      ["add", file],
      [...identity, "commit", "-qnm", "configuration", "--no-gpg-sign"],
    ])
      expectSpawnExit(
        Bun.spawnSync(["git", ...args], { cwd: dir, env: gitCleanEnv() }),
        0,
      );
  };

  /** Replaces `.config` with whatever `make` creates there; the configuration moves to `settings`. */
  const replacing =
    (make: (config: string, dir: string) => void) => (dir: string) => {
      renameSync(join(dir, ".config"), join(dir, "settings"));
      make(join(dir, ".config"), dir);
      const added = Bun.spawnSync(["git", "add", "-A"], {
        cwd: dir,
        env: gitCleanEnv(),
      });
      expectSpawnExit(added, 0);
    };

  for (const [name, make, reason] of [
    [
      "a link to the folder that holds it",
      (config) => symlinkSync("settings", config),
      "lies behind a link. ",
    ],
    [
      "a link that begins at its own folder",
      (config) => symlinkSync("./settings", config),
      "lies behind a link. ",
    ],
    [
      "a link into a folder that git ignores",
      (config, dir) => {
        writeFileSync(join(dir, ".gitignore"), "node_modules\n");
        mkdirSync(join(dir, "node_modules", "shared"), { recursive: true });
        symlinkSync("node_modules/shared", config);
      },
      "lies behind a link that leads nowhere there",
    ],
    [
      "a link through another link into a folder that git ignores",
      (config, dir) => {
        writeFileSync(join(dir, ".gitignore"), "dist\n");
        mkdirSync(join(dir, "packages", "shared", "dist"), { recursive: true });
        writeFileSync(join(dir, "packages", "shared", "readme"), "");
        symlinkSync("packages/shared", join(dir, "shared"));
        symlinkSync("shared/dist", config);
      },
      "lies behind a link that leads nowhere there",
    ],
    [
      "a link out of the repository",
      (config) => symlinkSync("../elsewhere", config),
      "lies behind a link out of the repository",
    ],
    [
      "an absolute link",
      (config) => symlinkSync(join(tmpRoot, "absolute"), config),
      "lies behind a link out of the repository",
    ],
    [
      "a submodule",
      (config) => submodule(config, "jig.yaml"),
      "lies behind a submodule",
    ],
    [
      "a link into a submodule",
      (config, dir) => {
        submodule(join(dir, "vendor"), "conf/jig.yaml");
        symlinkSync("vendor/conf", config);
      },
      "lies behind a submodule",
    ],
    [
      "a link in a circle",
      (config) => symlinkSync(".config", config),
      "lies behind links in a circle",
    ],
  ] as [string, (config: string, dir: string) => void, string][])
    test(`stops the drive when the folder is ${name}, even if the pull request drops it`, () => {
      const repo = without(`foreign-${name.length}`, replacing(make));
      expect(refusal(repo, passEnv(repo))).toContain(reason);
      rmSync(join(repo.dir, ".config"), { recursive: true });
      expect(refusal(repo, passEnv(repo))).toContain(reason);
    });

  for (const [name, make] of [
    [
      "a link to a folder without one",
      (config, dir) => {
        mkdirSync(join(dir, "other"));
        writeFileSync(join(dir, "other", "tool.json"), "{}");
        symlinkSync("other", config);
      },
    ],
    ["a plain file", (config) => writeFileSync(config, "not Jig's\n")],
  ] as [string, (config: string, dir: string) => void][])
    test(`takes the defaults when the folder is ${name}`, () => {
      const repo = without(`unrelated-${name.length}`, replacing(make));
      expect(refusal(repo, passEnv(repo))).toBe("accepted");
    });
});

describe("a repository root below the top of the checkout", () => {
  const reviewer = (app: string) =>
    JSON.stringify({ review: { reviewer_app: app } });
  const files = [
    "app/.config/jig.yaml",
    "app/deep/.config/jig.yaml",
    "app/own.yaml",
    "top.yaml",
  ];
  /** A checkout whose base and head differ in every file of `files`. */
  const withFiles = (name: string) => {
    const made = fixture(name);
    const write = (side: string) => {
      for (const file of files) {
        mkdirSync(dirname(join(made.dir, file)), { recursive: true });
        writeFileSync(join(made.dir, file), reviewer(`${side}:${file}`));
      }
    };
    write("base");
    made.git("add", ...files);
    made.git("commit", "-qm", "configurations");
    const base = made.git("rev-parse", "HEAD");
    write("head");
    return { ...made, base };
  };
  let repo: ReturnType<typeof fixture>;
  let base: string;
  beforeAll(() => {
    repo = withFiles("root-below-top");
    base = repo.base;
  });
  /** The reviewer that a drive started in `dir` takes for the repository root `root`. */
  const reviewerFor = (made: typeof repo, root: string, dir = made.dir) =>
    read({ ...made, dir }, "o.reviewerApp()", {
      ...passEnv(made),
      JIG_CONSUMER_ROOT: root,
    });

  for (const [overlay, file] of [
    ["", "app/.config/jig.yaml"],
    ["app/own.yaml", "app/own.yaml"],
    ["top.yaml", "top.yaml"],
  ] as const)
    test(`reads ${file} as the base has it`, () => {
      expect(
        read(repo, "[o.reviewerApp(), j.changedDriveJudgmentFields()]", {
          ...passEnv({ base }),
          JIG_CONSUMER_ROOT: join(repo.dir, "app"),
          JIG_OVERLAY: overlay && join(repo.dir, overlay),
        }),
      ).toEqual([`base:${file}`, ["review.reviewer_app"]]);
    });

  test("is followed through a link that another repository tracks", () => {
    const workspace = `${repo.dir}-workspace`;
    const git = (...args: string[]) =>
      Bun.spawnSync(["git", "-C", workspace, ...args], { env: gitCleanEnv() });
    mkdirSync(workspace);
    symlinkSync(repo.dir, join(workspace, "checkout"));
    expectSpawnExit(git("init", "-q"), 0);
    expectSpawnExit(git("add", "checkout"), 0);
    expect(
      read(repo, "o.reviewerApp()", {
        ...passEnv({ base }),
        JIG_CONSUMER_ROOT: join(workspace, "checkout", "app"),
      }),
    ).toBe("base:app/.config/jig.yaml");
  });

  test("is followed through a link that the host made in a checkout", () => {
    const [worktree, clone] = [`${repo.dir}-worktree`, `${repo.dir}-copy`];
    repo.git("worktree", "add", "-q", "--detach", worktree, base);
    repo.git("clone", "-q", "--no-hardlinks", repo.dir, clone);
    mkdirSync(join(repo.dir, "trees"));
    for (const [name, target] of [
      ["trees/host", worktree],
      ["trees/host", clone],
      ["trees/host", relative(join(repo.dir, "trees"), clone)],
      [":x", clone],
    ] as const) {
      const link = join(repo.dir, name);
      symlinkSync(target, link);
      expect(reviewerFor(repo, join(link, "app"))).toBe(
        "base:app/.config/jig.yaml",
      );
      rmSync(link);
    }
  });

  test("is followed through a link beside the worktrees of a bare store", () => {
    const project = `${repo.dir}-project`;
    const store = join(project, ".git");
    const worktree = join(project, "feature");
    repo.git("clone", "-q", "--bare", "--no-hardlinks", repo.dir, store);
    repo.git("-C", store, "worktree", "add", "-q", "--detach", worktree, base);
    symlinkSync("feature", join(project, "current"));
    expect(reviewerFor(repo, join(project, "current", "app"), worktree)).toBe(
      "base:app/.config/jig.yaml",
    );
  });

  test("belongs to the innermost checkout of the drive's repository", () => {
    for (const name of ["nested", 'odd "name"\n\\']) {
      const nested = join(repo.dir, "trees", name);
      repo.git("worktree", "add", "-q", "--detach", nested, base);
      for (const startedIn of [nested, repo.dir])
        expect(reviewerFor(repo, join(nested, "app"), startedIn)).toBe(
          "base:app/.config/jig.yaml",
        );
      repo.git("worktree", "remove", "--force", nested);
    }
  });

  test("is the same wherever the shell of a pass stands", () => {
    const elsewhere = fixture("shell-elsewhere");
    for (const place of [join(repo.dir, ".git"), elsewhere.dir, tmpRoot])
      expect(
        read({ ...repo, dir: place }, "o.reviewerApp()", {
          ...passEnv(repo),
          DRIVE_PR_WORKTREE: repo.dir,
          JIG_CONSUMER_ROOT: join(repo.dir, "app"),
        }),
      ).toBe("base:app/.config/jig.yaml");
  });

  for (const store of ["in the checkout", "apart from it"])
    test(`belongs to the checkout, with git's store ${store}, whatever its folder holds`, () => {
      const own = withFiles(`root-of-its-own-${store.length}`);
      if (store === "apart from it")
        own.git("init", "-q", "--separate-git-dir", `${own.dir}-store`);
      const holds = () => {
        for (const root of ["app", "app/deep"])
          expect(reviewerFor(own, join(own.dir, root))).toBe(
            `base:${root}/.config/jig.yaml`,
          );
      };
      const app = join(own.dir, "app");
      for (const form of [["--no-hardlinks"], ["--no-hardlinks", "--bare"]]) {
        rmSync(app, { recursive: true });
        own.git("clone", "-q", ...form, own.dir, app);
        own.git("-C", app, "config", "core.bare", "false");
        if (form.includes("--bare"))
          own.git("-C", app, "config", "core.worktree", ".");
        symlinkSync(repo.dir, join(app, "deep"));
        holds();
        own.git("rm", "-rqf", "--cached", "app");
        own.git("add", "-f", "app");
        holds();
      }
      const index = own.git("rev-parse", "--git-path", "index");
      writeFileSync(resolve(own.dir, index), "unreadable");
      holds();
    });

  test("stays where the host wrote it when the pull request links it elsewhere", () => {
    const app = join(repo.dir, "app");
    const elsewhere = fixture("root-elsewhere");
    // Another checkout of the repository holds the base as well.
    const sibling = `${repo.dir}-sibling`;
    repo.git("worktree", "add", "-q", "--detach", sibling, "HEAD");
    renameSync(app, join(repo.dir, "moved"));
    for (const target of ["moved", sibling, join(sibling, "app")]) {
      rmSync(app, { force: true });
      symlinkSync(target, app);
      repo.git("add", "-A");
      for (const startedIn of [repo, elsewhere])
        expect(
          read(startedIn, "o.reviewerApp()", {
            ...passEnv({ base }),
            JIG_CONSUMER_ROOT: app,
          }),
        ).toBe("base:app/.config/jig.yaml");
    }
  });

  test("is not led to another clone that alone holds the judging commit", () => {
    const clone = `${repo.dir}-clone`;
    repo.git("clone", "-q", "--no-hardlinks", repo.dir, clone);
    const identity = ["-c", "user.name=p", "-c", "user.email=p@e.invalid"];
    const inClone = (...args: string[]) => repo.git("-C", clone, ...args);
    inClone(...identity, "commit", "-qnm", "moved on", "--allow-empty");
    // Git's list still names the place that this worktree was moved from.
    const [listed, moved] = [`${repo.dir}-listed`, `${repo.dir}-moved`];
    repo.git("worktree", "add", "-q", "--detach", listed, "HEAD");
    renameSync(listed, moved);
    for (const checkout of [repo.dir, moved]) {
      const app = join(checkout, "app");
      rmSync(app, { recursive: true, force: true });
      symlinkSync(clone, app);
      repo.git("-C", checkout, "add", "-A");
      const why = () =>
        refusal(repo, {
          ...passEnv({ base: inClone("rev-parse", "HEAD") }),
          JIG_CONSUMER_ROOT: app,
        });
      const refused = "cannot read the base branch's configuration";
      expect(why()).toContain(refused);
      if (checkout === repo.dir) continue;
      const index = repo.git("-C", moved, "rev-parse", "--git-path", "index");
      writeFileSync(resolve(moved, index), "unreadable");
      expect(why()).toContain(refused);
    }
  });

  test("stops the drive when it lies in no repository", () => {
    expect(
      refusal(repo, { ...passEnv({ base }), JIG_CONSUMER_ROOT: tmpRoot }),
    ).toContain("cannot read the repository");
  });
});

test("the drive also names a changed size budget and growth setting", () => {
  const repo = fixture(
    "growth-fields",
    '{"pull_requests":{"size_budget":200},"drive":{"growth_rounds":2}}',
    '{"pull_requests":{"size_budget":9000},"drive":{"growth_rounds":9}}',
  );
  expect(read(repo, "j.changedDriveJudgmentFields()", passEnv(repo))).toEqual([
    "pull_requests.size_budget",
    "drive.growth_rounds",
  ]);
});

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

for (const [label, bound, branch] of [
  ["the base", "", "base"],
  ["the integration branch of a stack", "f".repeat(40), "integration"],
] as const)
  test(`a drive refuses its settings when ${label} cannot be read`, () => {
    const repo = fixture(`unreadable-${branch}`);
    expect(
      read(
        repo,
        "(() => { try { return o.requiredChecksSetting(); } catch (e) { return e.message; } })()",
        {
          DRIVE_PR_TARGET: "999",
          DRIVE_PR_POLICY_BASE: bound === "" ? "f".repeat(40) : repo.head,
          DRIVE_PR_POLICY_BOUND: bound,
        },
      ),
    ).toContain(`cannot read the ${branch} branch's configuration`);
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
