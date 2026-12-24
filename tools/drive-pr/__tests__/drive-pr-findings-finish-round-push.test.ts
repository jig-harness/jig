/**
 * drive-pr suite: answer-summary-finding.ts, assert-post-allowed.ts, resolve-held-thread.ts, finish-round.ts and list-unresolved-threads.ts.
 * Shared fixtures and probes live in drive-pr-harness.ts.
 */

import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";

import { tmpdir } from "node:os";

import { join, delimiter } from "node:path";

import {
  SCRIPTS,
  PREV,
  binDir,
  gitCleanEnv,
  makeUnresolvedMergeRepo,
  writeFixture,
  useDrivePrSuite,
} from "./drive-pr-harness.ts";

import { scriptArgv } from "../../../lib/test-helpers/script-argv.ts";

import { makeStalledSequencerRepo } from "./stalled-sequencer-repo.ts";

import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";

import { createFindingsFinishRoundFixtures } from "./drive-pr-findings-finish-round-fixtures.ts";

import { readState, writeState } from "./state-rows.ts";

import { CONTEXT_PATTERN } from "../../../packages/harness/src/skills/drive-pr/lib/context-ignore.ts";

useDrivePrSuite();

// These cases run finish-round.ts against real git and the stub gh. Measured
// on an idle machine, the slowest case takes about 2 s apart from the two
// listing-stop cases that deliberately wait out a 12 s or 5 s deadline and
// declare 60 s each; a shared runner starved of CPU can take these past the
// suite's 30s per-test default. This is the end-to-end budget the suite's
// other driver cases declare.
setDefaultTimeout(120_000);

describe("finish-round.ts", () => {
  const findingsFinishRoundFixtures = createFindingsFinishRoundFixtures();
  const {
    finishSequence,
    recordingGit,
    scratchWithOrigin,
    stateEnv,
    seed,
    finishRound,
  } = findingsFinishRoundFixtures;

  it("the fake git push rejects an unsupported flag before reporting success", () => {
    const dir = mkdtempSync(join(tmpdir(), "finish-round-git-flag-"));
    try {
      const bin = recordingGit(dir, join(dir, "push.log"));
      const result = Bun.spawnSync([
        join(bin, "git"),
        "push",
        "--forse-with-lease",
        "origin",
        "abc:refs/heads/feature/test",
      ]);
      expect(result.exitCode).toBe(2);
      expect(result.stderr.toString()).toContain(
        "unknown argument: --forse-with-lease",
      );
      expect(existsSync(join(dir, "push.log"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the fake git push rejects the remote and refspec swapped", () => {
    // Presence checks alone ("did 'origin' and a refspec token occur
    // somewhere") would still accept an accidentally swapped invocation —
    // guarded-push.ts always calls git(['push', ...extra, 'origin', refspec]),
    // so the remote must come immediately before the refspec.
    const dir = mkdtempSync(join(tmpdir(), "finish-round-git-swap-"));
    try {
      const bin = recordingGit(dir, join(dir, "push.log"));
      const result = Bun.spawnSync([
        join(bin, "git"),
        "push",
        "abc:refs/heads/feature/test",
        "origin",
      ]);
      expect(result.exitCode).toBe(2);
      expect(result.stderr.toString()).toContain(
        "expected remote 'origin' first",
      );
      expect(existsSync(join(dir, "push.log"))).toBe(false);

      // Sanity: the correctly ordered call still succeeds.
      const ok = Bun.spawnSync([
        join(bin, "git"),
        "push",
        "origin",
        "abc:refs/heads/feature/test",
      ]);
      expect(ok.exitCode).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the fake git push rejects a refspec with an empty source", () => {
    const dir = mkdtempSync(join(tmpdir(), "finish-round-git-empty-source-"));
    try {
      const bin = recordingGit(dir, join(dir, "push.log"));
      const result = Bun.spawnSync([
        join(bin, "git"),
        "push",
        "origin",
        ":refs/heads/feature/test",
      ]);
      expect(result.exitCode).toBe(2);
      expect(result.stderr.toString()).toContain(
        "expected a refs/heads/* refspec",
      );
      expect(existsSync(join(dir, "push.log"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the fake gh rejects an empty flag value before serving a fixture", () => {
    const result = Bun.spawnSync([
      join(binDir, "gh"),
      "pr",
      "view",
      "--json",
      "",
    ]);
    expect(result.exitCode).toBe(2);
    expect(result.stderr.toString()).toContain("missing flag value");
  });

  it("the fake gh rejects a snapshot projection without required fields", () => {
    const result = Bun.spawnSync([
      join(binDir, "gh"),
      "pr",
      "view",
      "4981",
      "--json",
      "number,labels",
    ]);
    expect(result.exitCode).toBe(2);
    expect(result.stderr.toString()).toContain("unexpected --json projection");
  });

  it("the fake gh returns only requested fields from a valid projection", () => {
    const { dir } = writeFixture({});
    const result = Bun.spawnSync(
      [join(binDir, "gh"), "pr", "view", "999", "--json", "state"],
      { env: { ...process.env, DRIVE_PR_FIXTURES: dir } },
    );
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout.toString())).toEqual({ state: "OPEN" });
  });

  it("the fake gh rejects a selector outside its PR fixture", () => {
    const result = Bun.spawnSync([
      join(binDir, "gh"),
      "pr",
      "view",
      "998",
      "--json",
      "state",
    ]);
    expect(result.exitCode).toBe(2);
    expect(result.stderr.toString()).toContain("expected PR selector 999");
  });

  // ── The pre-push refusals ────────────────────────────────────────────────

  it("refuses a DIRTY worktree, and pushes nothing", async () => {
    const repo = scratchWithOrigin();
    writeFileSync(
      join(repo.dir, "uncommitted.txt"),
      "a fix nobody committed\n",
    );
    const r = await finishRound({ repo });
    expect(r.exitCode).toBe(3);
    expect(r.report.state).toBe("REFUSED_UNCLEAN");
    expect(r.report.pushed).toBe(false);
    // The load-bearing half: the refusal is worth nothing if it lands AFTER
    // the one irreversible act. An empty push log is the only evidence of
    // that ordering that the script cannot self-report.
    expect(r.pushed).toBe("");
    expect(r.stderr).toContain("uncommitted.txt");
  });

  // A repository that does not ignore `.context/`, once the drive has
  // excluded it: the round's own handoff and mailbox live in the tree.
  const ctxHomes: string[] = [];
  afterEach(() => {
    for (const dir of ctxHomes.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  const ownContext = async () => {
    const repo = scratchWithOrigin();
    // No user-level rule (`$XDG_CONFIG_HOME/git/ignore`, `core.excludesFile`)
    // may stand in for the clone-local exclusion the drive writes.
    const home = mkdtempSync(join(tmpdir(), "ctx-home-"));
    ctxHomes.push(home);
    const config = join(home, "gitconfig");
    writeFileSync(config, "");
    const isolated = {
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      GIT_CONFIG_GLOBAL: config,
      GIT_CONFIG_NOSYSTEM: "1",
    };
    const setup = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `const m = await import(${JSON.stringify(
          join(
            import.meta.dir,
            "../../../packages/harness/src/skills/drive-pr/lib/context-ignore.ts",
          ),
        )}); console.log(JSON.stringify(await m.ensureContextIgnored(process.argv[1])));`,
        repo.dir,
      ],
      {
        env: { ...gitCleanEnv(), ...isolated },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expectSpawnExit(
      {
        exitCode: setup.exitCode,
        stdout: setup.stdout.toString(),
        stderr: setup.stderr.toString(),
      },
      0,
      "ensureContextIgnored",
    );
    expect(JSON.parse(setup.stdout.toString()).kind).toBe("excluded");
    expect(
      readFileSync(join(repo.dir, ".git", "info", "exclude"), "utf8"),
    ).toContain(CONTEXT_PATTERN);
    const context = join(repo.dir, ".context");
    mkdirSync(context, { recursive: true });
    writeFileSync(join(context, "pr-drive-999.md"), "handoff\n");
    return {
      repo,
      env: {
        ...isolated,
        DRIVE_PR_HANDOFF_DIR: context,
        DRIVE_PR_MAILBOX_DIR: join(context, "drive-mailbox"),
      },
    };
  };

  it("pushes over the drive's own .context/ files once the drive excluded them", async () => {
    const { repo, env } = await ownContext();
    const r = await finishRound({ repo, env });
    expect(r.report.state).not.toBe("REFUSED_UNCLEAN");
    expect(r.pushed).not.toBe("");
  });

  it("still refuses an untracked file outside .context/", async () => {
    const { repo, env } = await ownContext();
    writeFileSync(join(repo.dir, "stray.txt"), "left over\n");
    const r = await finishRound({ repo, env });
    expect(r.report.state).toBe("REFUSED_UNCLEAN");
    expect(r.pushed).toBe("");
    expect(r.stderr).toContain("stray.txt");
    expect(r.stderr).not.toContain("?? .context/");
  });

  it("refuses an unconcluded merge whose worktree reads CLEAN, and pushes nothing", async () => {
    // `git status --porcelain` — even hardened — reports empty for a conflict
    // resolved back to the already-committed tree, while MERGE_HEAD sits in
    // the git-dir. A dirty-tree predicate alone passes this; the marker probe
    // is what refuses it.
    const repo = makeUnresolvedMergeRepo(
      `finish-round-merge-${++finishSequence.value}`,
    );
    Bun.spawnSync(
      [
        "git",
        "remote",
        "add",
        "origin",
        "git@github.com:example-org/example-repo.git",
      ],
      { cwd: repo.dir, env: gitCleanEnv(), stdout: "pipe", stderr: "pipe" },
    );
    const r = await finishRound({ repo });
    expect(r.exitCode).toBe(3);
    expect(r.report.state).toBe("REFUSED_UNCLEAN");
    expect(String(r.report.reason)).toContain("MERGE_HEAD");
    expect(r.pushed).toBe("");
  });

  it("refuses a multi-commit cherry-pick concluded at a stop with a bare commit, and pushes nothing", async () => {
    const repo = makeStalledSequencerRepo(
      `finish-round-sequencer-${++finishSequence.value}`,
    );
    expect(existsSync(join(repo.dir, ".git", "CHERRY_PICK_HEAD"))).toBe(false);
    expect(existsSync(join(repo.dir, ".git", "sequencer", "todo"))).toBe(true);
    Bun.spawnSync(
      [
        "git",
        "remote",
        "add",
        "origin",
        "git@github.com:example-org/example-repo.git",
      ],
      { cwd: repo.dir, env: gitCleanEnv(), stdout: "pipe", stderr: "pipe" },
    );
    const r = await finishRound({ repo });
    expectSpawnExit(r, 3, "sequencer refusal");
    expect(r.report.state).toBe("REFUSED_UNCLEAN");
    expect(String(r.report.reason)).toContain("sequencer/todo");
    expect(String(r.report.reason)).toContain("git cherry-pick --continue");
    expect(r.pushed).toBe("");
  });

  // ── The push refusal, propagated ─────────────────────────────────────────

  it("re-acquires ci:hold after a human unlabel only once fresh required CI completed", async () => {
    const r = await finishRound({
      fixture: { threads: [] },
      seedState: async ({ stateDir, fixtureDir, cwd }) => {
        await seed(stateDir, fixtureDir, cwd, [
          "set-ci-hold",
          "999",
          "--set",
          "held",
          "--event-id",
          "LE_1",
          "--head",
          Bun.spawnSync(["git", "rev-parse", "HEAD"], {
            cwd,
            env: gitCleanEnv(),
          })
            .stdout.toString()
            .trim(),
          "--actor-name",
          "drive-user",
          "--created-at",
          "2026-09-10T09:59:00Z",
          "--check-run-watermark",
          "10000",
        ]);
        writeFileSync(
          join(fixtureDir, "timeline.json"),
          JSON.stringify([
            {
              node_id: "LE_1",
              event: "labeled",
              label: { name: "ci:hold" },
              actor: { login: "drive-user" },
              created_at: "2026-09-10T09:59:00Z",
            },
            {
              node_id: "LE_2",
              event: "unlabeled",
              label: { name: "ci:hold" },
              actor: { login: "human-user" },
              created_at: "2026-09-10T10:00:00Z",
            },
          ]),
        );
        const runsPath = join(fixtureDir, "check-runs.json");
        const runs = JSON.parse(readFileSync(runsPath, "utf8")) as {
          check_runs: Array<{ id: number; name: string }>;
        };
        for (const run of runs.check_runs) {
          if (
            ["code-quality-and-build", "tests", "Schema gate"].includes(
              run.name,
            )
          )
            run.id += 20_000;
        }
        writeFileSync(runsPath, JSON.stringify(runs));
      },
    });
    expect(r.exitCode).toBe(0);
    expect(r.pushed).not.toBe("");
    const state = readState(r.stateDir, "999") as {
      ciHold: { phase: string; eventId: string };
    };
    expect(state.ciHold).toMatchObject({ phase: "held", eventId: "LE_3" });
  });

  // A hold this drive released on a head whose unlabel CI never ran: GitHub
  // runs no `pull_request` workflow while the PR conflicts with its base, and
  // the push waiting here is the conflict resolution. `sentinels` are the
  // fixture switches to arm (`push-fails`, `push-resolves-conflict`).
  const releasedWithoutUnlabelCi = (
    mergeable: string,
    sentinels: string[] = [],
  ) =>
    finishRound({
      fixture: { threads: [], mergeable },
      seedState: async ({ stateDir, fixtureDir, cwd }) => {
        for (const name of sentinels) writeFileSync(join(fixtureDir, name), "");
        const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], {
          cwd,
          env: gitCleanEnv(),
        })
          .stdout.toString()
          .trim();
        await seed(stateDir, fixtureDir, cwd, [
          "set-ci-hold",
          "999",
          "--set",
          "released",
          "--event-id",
          "LE_2",
          "--head",
          head,
          "--actor-name",
          "drive-user",
          "--created-at",
          "2026-09-10T10:00:00Z",
          "--check-run-watermark",
          "10000",
        ]);
        writeFileSync(
          join(fixtureDir, "timeline.json"),
          JSON.stringify(
            [
              ["labeled", "2026-09-10T09:59:00Z"],
              ["unlabeled", "2026-09-10T10:00:00Z"],
            ].map(([event, createdAt], index) => ({
              node_id: `LE_${index + 1}`,
              event,
              label: { name: "ci:hold" },
              actor: { login: "drive-user" },
              created_at: createdAt,
            })),
          ),
        );
      },
    });

  it("pushes a conflicting PR's resolution without re-adding the hold its released head never got CI for", async () => {
    const failed = await releasedWithoutUnlabelCi("CONFLICTING", [
      "push-fails",
      "push-resolves-conflict",
    ]);
    expectSpawnExit(failed, 1, "conflicting PR resolution");
    expect(failed.report.state).toBe("PUSH_FAILED");
    expect(failed.stderr).toContain("conflicts with its base");
    // No hold was taken for the push, so a failed one has none to roll back.
    expect(failed.stderr).not.toContain("CI hold label");
    rmSync(join(failed.fixtureDir, "push-fails"));
    const r = await finishRound({
      repo: failed.repo,
      fixtureDir: failed.fixtureDir,
      stateDir: failed.stateDir,
    });
    expectSpawnExit(r, 0, "conflicting PR resolution retry");
    expect(r.pushed).not.toBe("");
    const timeline = JSON.parse(
      readFileSync(join(r.fixtureDir, "timeline.json"), "utf8"),
    ) as unknown[];
    expect(timeline).toHaveLength(2);
    const state = readState(r.stateDir, "999") as {
      ciHold: Record<string, unknown>;
    };
    expect(state.ciHold).toMatchObject({ phase: "released", eventId: "LE_2" });
  });

  it("still waits for the unlabel CI on a released head GitHub can run it on, or whose mergeability is not yet known or cannot be read", async () => {
    for (const [mergeable, sentinels] of [
      ["MERGEABLE", []],
      ["UNKNOWN", []],
      ["CONFLICTING", ["no-mergeability"]],
    ] as const) {
      const r = await releasedWithoutUnlabelCi(mergeable, [...sentinels]);
      expectSpawnExit(r, 4, `${mergeable} ${sentinels.join(" ")}`);
      expect(r.report.state).toBe("CI_HOLD_WAIT");
      expect(r.pushed).toBe("");
      expect(r.stderr).toContain("triggered by the latest unlabel");
    }
  });

  it("stops with the named listing stop and its page count when the hold's check-runs listing is cut short", async () => {
    // Every non-hanging `gh` call ahead of check-runs (base resolution, thread
    // listing, PR state and timeline) shares `GH_CALL_TIMEOUT`; 3 s clears the
    // bash+jq stub under heavy CPU contention (measured up to 0.97 s) while
    // keeping the 4× whole-listing deadline (12 s) well under the 60 s hang.
    const r = await finishRound({
      fixture: { threads: [], checkRunsHang: true },
      env: { GH_CALL_TIMEOUT: "3" },
    });
    expectSpawnExit(r, 25, "check-runs listing stop");
    expect(r.report.state).toBe("CHECK_RUNS_UNREADABLE");
    expect(r.report).toHaveProperty("listingPagesRead");
    expect(r.pushed).toBe("");
  }, 60_000);

  it("carries the page count the hold's listing read before it was cut short into the report", async () => {
    // The page-by-page walk, which counts the pages it read, runs only with
    // the forge budget and a read cache. With the budget enabled, the first
    // `gh` call (`pr view` for the round base) opens and migrates the budget
    // store, resolves the quota owner (`gh api user`), paces and then runs
    // `gh` inside one `GH_CALL_TIMEOUT` deadline (measured up to 1.70 s under
    // heavy CPU contention); 5 s gives that path headroom while still killing
    // the hanging second page (60 s) at the per-page deadline.
    const cacheDir = mkdtempSync(join(tmpdir(), "finish-round-gh-cache-"));
    try {
      const r = await finishRound({
        fixture: { threads: [], checkRunsSecondPageHangs: true },
        env: {
          GH_CALL_TIMEOUT: "5",
          JIG_FORGE_BUDGET: "on",
          JIG_GH_CACHE_DIR: cacheDir,
        },
      });
      expectSpawnExit(r, 25, "check-runs listing stop page count");
      expect(r.report.state).toBe("CHECK_RUNS_UNREADABLE");
      expect(r.report.listingPagesRead).toBe(1);
      expect(r.pushed).toBe("");
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  }, 60_000);

  it("pushes a PR that has conflicted since it opened, before any CI ran on it, without taking the hold", async () => {
    const r = await finishRound({
      fixture: { threads: [], mergeable: "CONFLICTING" },
      seedState: async ({ fixtureDir }) => {
        writeFileSync(join(fixtureDir, "push-resolves-conflict"), "");
        writeFileSync(join(fixtureDir, "timeline.json"), "[]");
        // No required check ever ran; the reviewer's run stays.
        const runsPath = join(fixtureDir, "check-runs.json");
        const runs = JSON.parse(readFileSync(runsPath, "utf8")) as {
          check_runs: Array<{ name: string }>;
        };
        runs.check_runs = runs.check_runs.filter(
          (run) =>
            !["code-quality-and-build", "tests", "Schema gate"].includes(
              run.name,
            ),
        );
        writeFileSync(runsPath, JSON.stringify(runs));
      },
    });
    expectSpawnExit(r, 0, "conflicting PR push");
    expect(r.pushed).not.toBe("");
    expect(r.stderr).toContain("conflicts with its base");
    expect(
      JSON.parse(readFileSync(join(r.fixtureDir, "timeline.json"), "utf8")),
    ).toEqual([]);
    const state = readState(r.stateDir, "999") as { ciHold: unknown };
    expect(state.ciHold).toBeNull();
  });

  it("recovers an interrupted acquisition followed by a human removal without wedging", async () => {
    const r = await finishRound({
      fixture: { threads: [] },
      seedState: async ({ stateDir, fixtureDir, cwd }) => {
        const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], {
          cwd,
          env: gitCleanEnv(),
        })
          .stdout.toString()
          .trim();
        await seed(stateDir, fixtureDir, cwd, [
          "set-ci-hold",
          "999",
          "--set",
          "held",
          "--event-id",
          "LE_seed",
          "--head",
          head,
          "--actor-name",
          "drive-user",
          "--created-at",
          "2026-09-10T09:58:00Z",
          "--check-run-watermark",
          "10000",
        ]);
        const state = readState(stateDir, "999") as Record<string, unknown>;
        state.ciHold = {
          phase: "acquiring",
          previousEventId: null,
          head,
          actor: "drive-user",
          createdAt: "2026-09-10T09:59:00Z",
          checkRunWatermark: 10_000,
        };
        writeState(stateDir, "999", state);
        writeFileSync(
          join(fixtureDir, "timeline.json"),
          JSON.stringify([
            {
              node_id: "LE_1",
              event: "labeled",
              label: { name: "ci:hold" },
              actor: { login: "drive-user" },
              created_at: "2026-09-10T09:59:00Z",
            },
            {
              node_id: "LE_2",
              event: "unlabeled",
              label: { name: "ci:hold" },
              actor: { login: "human-user" },
              created_at: "2026-09-10T10:00:00Z",
            },
          ]),
        );
      },
    });
    expect(r.exitCode).toBe(4);
    expect(r.pushed).toBe("");
    const state = readState(r.stateDir, "999") as {
      ciHold: Record<string, unknown>;
    };
    expect(state.ciHold).toMatchObject({
      phase: "released",
      eventId: "LE_2",
      checkRunWatermark: 10_000,
      source: "external",
    });
  });

  it("preserves an interrupted acquisition while its live label event lags across a head move", async () => {
    const r = await finishRound({
      fixture: { threads: [], ciHeld: true },
      seedState: async ({ stateDir, fixtureDir, cwd }) => {
        const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], {
          cwd,
          env: gitCleanEnv(),
        })
          .stdout.toString()
          .trim();
        await seed(stateDir, fixtureDir, cwd, [
          "set-ci-hold",
          "999",
          "--set",
          "held",
          "--event-id",
          "LE_seed",
          "--head",
          head,
          "--actor-name",
          "drive-user",
          "--created-at",
          "2026-09-10T09:58:00Z",
          "--check-run-watermark",
          "10000",
        ]);
        const state = readState(stateDir, "999") as Record<string, unknown>;
        state.ciHold = {
          phase: "acquiring",
          previousEventId: null,
          head: PREV,
          actor: "drive-user",
          createdAt: "2026-09-10T09:59:00Z",
          checkRunWatermark: 10_000,
        };
        writeState(stateDir, "999", state);
      },
    });
    expect(r.exitCode).toBe(4);
    expect(r.pushed).toBe("");
    const state = readState(r.stateDir, "999") as {
      ciHold: Record<string, unknown>;
    };
    expect(state.ciHold).toMatchObject({
      phase: "acquiring",
      head: PREV,
      previousEventId: null,
    });
  });

  it("recovers an interrupted release with intervening transitions without wedging", async () => {
    const r = await finishRound({
      fixture: { threads: [] },
      seedState: async ({ stateDir, fixtureDir, cwd }) => {
        const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], {
          cwd,
          env: gitCleanEnv(),
        })
          .stdout.toString()
          .trim();
        await seed(stateDir, fixtureDir, cwd, [
          "set-ci-hold",
          "999",
          "--set",
          "held",
          "--event-id",
          "LE_1",
          "--head",
          head,
          "--actor-name",
          "drive-user",
          "--created-at",
          "2026-09-10T09:58:00Z",
          "--check-run-watermark",
          "10000",
        ]);
        const state = readState(stateDir, "999") as Record<string, unknown>;
        state.ciHold = {
          phase: "releasing",
          heldEventId: "LE_1",
          addedAtHead: head,
          heldActor: "drive-user",
          heldCreatedAt: "2026-09-10T09:58:00Z",
          head,
          actor: "drive-user",
          createdAt: "2026-09-10T09:59:00Z",
          checkRunWatermark: 10_000,
        };
        writeState(stateDir, "999", state);
        writeFileSync(
          join(fixtureDir, "timeline.json"),
          JSON.stringify([
            {
              node_id: "LE_1",
              event: "labeled",
              label: { name: "ci:hold" },
              actor: { login: "drive-user" },
              created_at: "2026-09-10T09:58:00Z",
            },
            {
              node_id: "LE_2",
              event: "unlabeled",
              label: { name: "ci:hold" },
              actor: { login: "drive-user" },
              created_at: "2026-09-10T09:59:00Z",
            },
            {
              node_id: "LE_3",
              event: "labeled",
              label: { name: "ci:hold" },
              actor: { login: "human-user" },
              created_at: "2026-09-10T09:59:30Z",
            },
            {
              node_id: "LE_4",
              event: "unlabeled",
              label: { name: "ci:hold" },
              actor: { login: "human-user" },
              created_at: "2026-09-10T10:00:00Z",
            },
          ]),
        );
      },
    });
    expect(r.exitCode).toBe(4);
    expect(r.pushed).toBe("");
    const state = readState(r.stateDir, "999") as {
      ciHold: Record<string, unknown>;
    };
    expect(state.ciHold).toMatchObject({
      phase: "released",
      eventId: "LE_4",
      checkRunWatermark: 10_000,
      source: "external",
    });
  });

  it("propagates guarded-push.ts's merged-PR refusal as its own exit 5, stamping nothing", async () => {
    const r = await finishRound({ fixture: { prState: "MERGED" } });
    expect(r.exitCode).toBe(5);
    expect(r.report.state).toBe("PR_NOT_OPEN");
    expect(r.pushed).toBe("");
    // Nothing downstream may run either: a stamp recorded here would vouch for
    // a push that never happened, and every held item would then read as
    // dispatchable against it.
    expect(r.report.stamped).toBe(false);
  });

  // ── The head-sync wait counts no round ───────────────────────────────────

  it("does not advance the durable round counter (the --no-count flag)", async () => {
    let stateDirSeen = "";
    let fixtureSeen = "";
    let cwdSeen = "";
    const r = await finishRound({
      seedState: async ({ stateDir, fixtureDir, cwd }) => {
        stateDirSeen = stateDir;
        fixtureSeen = fixtureDir;
        cwdSeen = cwd;
        // Step 1's gate counted the head that was UNDER REVIEW. The fix is
        // pushed on a different head, and nothing in step 6 may count it.
        await seed(stateDir, fixtureDir, cwd, [
          "bump-round",
          "999",
          "--head",
          PREV,
        ]);
      },
    });
    expect(r.exitCode).toBe(0);
    expect(r.report.headSynced).toBe(true);
    const after = await seed(stateDirSeen, fixtureSeen, cwdSeen, [
      "rounds",
      "999",
    ]);
    expect(after).toBe("1");

    // Non-vacuity: the head finish-round just synced to IS countable, so a
    // `rounds` that stayed at 1 above is the flag working — not a head the
    // counter would have ignored anyway. A `--no-count` regression shows up
    // here as 1 (finish-round already counted this head, so the counting call
    // finds `lastCountedHead` equal and returns), never as 2.
    const counting = Bun.spawn(
      scriptArgv(join(SCRIPTS, "drive-status.ts"), "999", "--json", "--once"),
      {
        cwd: cwdSeen,
        env: {
          ...stateEnv(stateDirSeen, fixtureSeen),
          PATH: `${binDir}${delimiter}${process.env.PATH}`,
          DRIVE_PR_FIXTURES: fixtureSeen,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    await counting.exited;
    const bumped = await seed(stateDirSeen, fixtureSeen, cwdSeen, [
      "rounds",
      "999",
    ]);
    expect(bumped).toBe("2");
  });

  // ── The drain ────────────────────────────────────────────────────────────

  it("drains a held thread and a held finding in one run", async () => {
    const r = await finishRound({
      fixture: {
        threads: [
          { id: "PRRT_live", path: "a.ts", bot: true },
          {
            id: "PRRT_held",
            bot: true,
            comments: [
              { authorAssociation: "NONE", body: "a finding" },
              {
                author: "example-user-2",
                authorAssociation: "OWNER",
                body: "**accepted** — fixed.",
              },
            ],
          },
        ],
      },
      seedState: async ({ stateDir, fixtureDir, cwd }) => {
        await seed(stateDir, fixtureDir, cwd, [
          "bump-round",
          "999",
          "--head",
          PREV,
        ]);
        await seed(stateDir, fixtureDir, cwd, [
          "hold",
          "999",
          "--key",
          "PRRT_held",
          "--kind",
          "thread",
          "--outcome",
          "accepted",
          // Matches `threadCommentNodes()`'s deterministic comment-1 URL for
          // a thread with an explicit `comments` array ending in a real
          // trusted accepted reply — required because resolve-held-thread.ts's
          // drain-time recheck re-verifies both the latest comment's URL AND
          // its outcome, not merely its URL.
          "--comment-url",
          "https://example.invalid/PRRT_held/comment-1",
        ]);
        await seed(
          stateDir,
          fixtureDir,
          cwd,
          [
            "hold",
            "999",
            "--key",
            "fp-held-1",
            "--kind",
            "finding",
            "--outcome",
            "accepted",
          ],
          "the extractor now bounds the retry, as asked.",
        );
      },
    });
    expect(r.exitCode).toBe(0);
    expect(r.report.state).toBe("FINISHED");
    // The thread went through the wrapper's mutation, and the finding through
    // a real POST — not merely "the script reported success".
    expect(r.resolved.trim()).toBe("PRRT_held");
    expect(r.posted.trim().split("\n").length).toBe(1);
    expect(JSON.parse(r.posted).body).toContain("fp-held-1");
    // Released one at a time as each dispatch succeeded, so a successor reads
    // back an empty batch rather than a batch it must re-derive.
    const held = await seed(r.stateDir, r.fixtureDir, r.repo.dir, [
      "held",
      "999",
    ]);
    expect(JSON.parse(held)).toEqual([]);
  });

  it("aborts as BATCH_UNREADABLE, not a per-item refusal, when release-held cannot read state after the answer already posted", async () => {
    const r = await finishRound({
      seedState: async ({ stateDir, fixtureDir, cwd }) => {
        await seed(
          stateDir,
          fixtureDir,
          cwd,
          [
            "hold",
            "999",
            "--key",
            "fp-release-unreadable",
            "--kind",
            "finding",
            "--outcome",
            "accepted",
          ],
          "the extractor now bounds the retry, as asked.",
        );
        // The claim succeeds against GOOD state; the stored state only becomes
        // unreadable as a side effect of the gh stub's own POST — i.e. AFTER
        // the claim, so this exercises the release step's own exit-3
        // handling, not the claim step's (already-covered) one.
        writeFileSync(join(fixtureDir, "corrupt-state-on-post"), "");
      },
    });
    expect(r.exitCode).toBe(1);
    expect(r.report.state).toBe("BATCH_UNREADABLE");
    // The answer really did post — the irreversible half succeeded — so the
    // report must say so rather than reading like nothing happened.
    expect(r.posted.trim().split("\n").length).toBe(1);
    expect(JSON.parse(r.posted).body).toContain("fp-release-unreadable");
    expect(String(r.report.reason)).toContain("fp-release-unreadable");
  });
});
