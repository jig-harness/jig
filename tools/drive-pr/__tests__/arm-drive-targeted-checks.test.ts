/**
 * Arming a drive that opts in to the targeted local checks: the flag reaches
 * `drive.ts` whichever way the drive starts, the report says what was asked
 * for, both flags are refused, and a choice no drive has shown is never
 * reported as a drive's.
 */

import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { scriptArgv } from "../../../lib/test-helpers/script-argv.ts";
import type { OrcaRunner } from "../../../plugin/shared/orca.ts";
import { isoFromMs } from "../../../plugin/shared/time.ts";
import {
  arm,
  type ArmInputs,
  type ArmReport,
  type LiveDrive,
  liveDriveIn,
  type TabDeps,
} from "../../../packages/harness/src/skills/drive-pr/lib/arm.ts";

const SCRIPT = join(
  import.meta.dir,
  "../../../packages/harness/src/skills/drive-pr/arm-drive.ts",
);
const IN_ORCA = { CLAUDECODE: "1", ORCA_CLI_COMMAND: "/opt/orca/bin/orca" };
const CLAUDE = { CLAUDECODE: "1" };
const TREE = "/work/tree";
const OPENED = {
  code: 0,
  stdout: JSON.stringify({
    ok: true,
    result: { terminal: { handle: "term_1" } },
  }),
};

const runner: OrcaRunner = async () => ({ ...OPENED, stderr: "" });

function live(targetedChecks: boolean | null, worktree = TREE): LiveDrive {
  return {
    pid: 7,
    worktree,
    started: isoFromMs(1_000_000),
    log: null,
    model: "sonnet",
    permissionMode: null,
    targetedChecks,
    doctor: null,
  };
}

/** Deps whose first look finds `before` (a live drive already) and later ones `after`. */
function deps(before: LiveDrive | null, after: LiveDrive | null): TabDeps {
  let looks = 0;
  let clock = 1_000_000;
  return {
    orca: runner,
    liveDrive: async () => (looks++ === 0 ? before : after),
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    confirmMs: 5_000,
    pollMs: 1_000,
  };
}

/** Deps whose first look finds `before`, then each look in `after` in turn, repeating the last. */
function depsSeq(
  before: LiveDrive | null,
  after: Array<LiveDrive | null>,
): TabDeps {
  let looks = 0;
  let clock = 1_000_000;
  return {
    orca: runner,
    liveDrive: async () => {
      if (looks++ === 0) return before;
      const index = Math.min(looks - 2, after.length - 1);
      return after[index] ?? null;
    },
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    confirmMs: 5_000,
    pollMs: 1_000,
  };
}

function inputs(
  forward: string[],
  value: ArmInputs["setting"]["value"],
  env: Record<string, string>,
): ArmInputs {
  return {
    request: { pr: "42", tree: "/work/tree", forward },
    setting: { value, source: "do_item.arm_drive" },
    model: { model: "sonnet", source: "the default" },
    passArgs: { words: [], source: "the default" },
    env,
    platform: "linux",
  };
}

const ARGS = (report: ArmReport) =>
  report.argv.slice(0, report.argv.indexOf("--"));

describe("the arm and the targeted-checks flags", () => {
  it("forwards --targeted-checks to drive.ts and reports the ask, in a tab, the background and a printed command", async () => {
    const forward = ["--targeted-checks"];
    const tab = await arm(
      inputs(forward, "tab", IN_ORCA),
      deps(null, live(null)),
    );
    expect(tab.report.status).toBe("armed");
    expect(ARGS(tab.report)).toContain("--targeted-checks");
    expect(tab.report.targetedChecks).toEqual({
      asked: "opt-in",
      drive: null,
      source: "--targeted-checks, taken up by the driver as it starts",
    });
    const background = await arm(
      inputs(forward, "auto", CLAUDE),
      deps(null, null),
    );
    expect(background.report.status).toBe("spawn");
    expect(ARGS(background.report)).toContain("--targeted-checks");
    expect(background.report.command).toContain("--targeted-checks");
    expect(background.report.targetedChecks.asked).toBe("opt-in");
    expect(background.report.targetedChecks.drive).toBeNull();
    const printed = await arm(
      inputs(forward, "print", CLAUDE),
      deps(null, null),
    );
    expect(printed.report.status).toBe("print");
    expect(printed.report.targetedChecks.asked).toBe("opt-in");
    expect(printed.report.targetedChecks.drive).toBeNull();
  });

  it("forwards --no-targeted-checks as a withdrawal, and reports nothing asked when neither is given", async () => {
    const withdraw = await arm(
      inputs(["--no-targeted-checks"], "auto", CLAUDE),
      deps(null, null),
    );
    expect(ARGS(withdraw.report)).toContain("--no-targeted-checks");
    expect(withdraw.report.targetedChecks).toEqual({
      asked: "withdraw",
      drive: null,
      source: "--no-targeted-checks, taken up by the driver as it starts",
    });
    const none = await arm(inputs([], "auto", CLAUDE), deps(null, null));
    expect(ARGS(none.report)).not.toContain("--targeted-checks");
    expect(none.report.targetedChecks).toEqual({
      asked: null,
      drive: null,
      source: "not asked; the drive keeps what it recorded, else off",
    });
  });

  it("does not claim the opt-in reached a live drive: it reports the live drive's own choice", async () => {
    for (const own of [false, true, null]) {
      const { report } = await arm(
        inputs(["--targeted-checks"], "tab", IN_ORCA),
        deps(live(own), null),
      );
      expect(report.status).toBe("already-live");
      expect(report.targetedChecks.asked).toBe("opt-in");
      expect(report.targetedChecks.drive).toBe(own);
      expect(report.targetedChecks.source).toContain(
        "this request did not apply to it",
      );
    }
  });

  it("reports the claim's word on a drive it started once the claim shows one", async () => {
    for (const [forward, asked] of [
      [[], null],
      [["--targeted-checks"], "opt-in"],
    ] as const) {
      const { report } = await arm(
        inputs([...forward], "tab", IN_ORCA),
        deps(null, live(true)),
      );
      expect(report.status).toBe("armed");
      expect(report.targetedChecks).toEqual({
        asked,
        drive: true,
        source: "the drive's own claim",
      });
    }
  });

  it("does not attribute a live drive in another worktree to the tab it opened", async () => {
    const { report } = await arm(
      inputs(["--targeted-checks"], "tab", IN_ORCA),
      deps(null, live(true, "/work/other-tree")),
    );
    expect(report.status).toBe("unconfirmed");
    expect(report.drive).toBeNull();
    expect(report.targetedChecks.drive).toBeNull();
  });

  it("attributes a drive whose claim spells the same worktree differently", async () => {
    const tree = mkdtempSync(join(tmpdir(), "arm-targeted-tree-"));
    try {
      const base = inputs([], "tab", IN_ORCA);
      const { report } = await arm(
        { ...base, request: { ...base.request, tree } },
        deps(null, live(true, `${tree}/`)),
      );
      expect(report.status).toBe("armed");
      expect(report.targetedChecks).toEqual({
        asked: null,
        drive: true,
        source: "the drive's own claim",
      });
    } finally {
      rmSync(tree, { recursive: true, force: true });
    }
  });

  it("attributes a drive whose claim reaches the worktree through a directory alias", async () => {
    const root = mkdtempSync(join(tmpdir(), "arm-targeted-alias-"));
    try {
      const tree = join(root, "tree");
      const other = join(root, "other");
      const alias = join(root, "alias");
      mkdirSync(tree);
      mkdirSync(other);
      symlinkSync(tree, alias, "junction");
      const base = inputs([], "tab", IN_ORCA);
      const statusIn = async (requested: string) =>
        (
          await arm(
            { ...base, request: { ...base.request, tree: requested } },
            deps(null, live(true, alias)),
          )
        ).report.status;
      expect(await statusIn(tree)).toBe("armed");
      expect(await statusIn(other)).toBe("unconfirmed");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not attribute a claim that names no absolute worktree, even from the requested tree", async () => {
    const base = inputs([], "tab", IN_ORCA);
    for (const claimed of [".", ""]) {
      const { report } = await arm(
        { ...base, request: { ...base.request, tree: process.cwd() } },
        deps(null, live(true, claimed)),
      );
      expect(report.status).toBe("unconfirmed");
      expect(report.drive).toBeNull();
    }
  });

  /** Arms on `row` with a path lookup that uses up all the time it is given, as on a stalled mount. */
  async function armOnStalledPath(row: LiveDrive) {
    let clock = 1_000_000;
    const lookups: Array<[string, number]> = [];
    const { report } = await arm(inputs([], "tab", IN_ORCA), {
      ...deps(null, row),
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      liveDrive: async () => (clock++ === 1_000_000 ? null : row),
      realpath: async (path, timeoutSec) => {
        const until = clock + timeoutSec * 1000;
        lookups.push([path, timeoutSec]);
        await Promise.resolve();
        clock = Math.max(clock, until);
        return null;
      },
    });
    return { report, lookups, spentMs: clock - 1_000_000 };
  }

  it("gives a stalled path lookup only what is left of the confirmation window", async () => {
    const { report, lookups, spentMs } = await armOnStalledPath(
      live(true, "/stalled/tree"),
    );
    expect(report.status).toBe("unconfirmed");
    // The window opens after the first look's millisecond; the second takes one more.
    expect(lookups).toEqual([
      ["/stalled/tree", 4.999],
      [TREE, 4.999],
    ]);
    expect(spentMs).toBe(5_001);
  });

  it("looks up no path for a row that started before the tab", async () => {
    const { report, lookups } = await armOnStalledPath({
      ...live(true, "/stalled/tree"),
      started: isoFromMs(0),
    });
    expect(report.status).toBe("unconfirmed");
    expect(lookups).toEqual([]);
  });

  it("keeps the confirmation window open for a choice stamped after the first live row", async () => {
    const { report } = await arm(
      inputs(["--targeted-checks"], "tab", IN_ORCA),
      depsSeq(null, [live(null), live(true)]),
    );
    expect(report.status).toBe("armed");
    expect(report.targetedChecks).toEqual({
      asked: "opt-in",
      drive: true,
      source: "the drive's own claim",
    });
  });

  it("reads a live drive's choice from drives.ts --json", () => {
    const row = (diag: object) => ({
      rows: [{ kind: "pr", key: "42", state: "live", pid: 3, diag }],
    });
    expect(
      liveDriveIn(row({ targetedChecks: true }), "42")?.targetedChecks,
    ).toBe(true);
    expect(
      liveDriveIn(row({ targetedChecks: false }), "42")?.targetedChecks,
    ).toBe(false);
    expect(liveDriveIn(row({}), "42")?.targetedChecks).toBeNull();
    expect(
      liveDriveIn(row({ targetedChecks: "yes" }), "42")?.targetedChecks,
    ).toBeNull();
  });
});

describe("arm-drive.ts command line", () => {
  async function runArm(args: string[]) {
    const tree = mkdtempSync(join(tmpdir(), "arm-targeted-"));
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env))
      if (
        v !== undefined &&
        !/^(GIT_|DRIVE_PR_|ORCA_|CONDUCTOR_|CODEX_|JIG__|JIG_LAUNCH$|JIG_DISPATCHED_FROM$|JIG_TARGETED_CHECKS$|CLAUDE_PID$)/.test(
          k,
        )
      )
        env[k] = v;
    expectSpawnExit(
      Bun.spawnSync(["git", "init", "-q", "-b", "main"], {
        cwd: tree,
        env,
        stdout: "pipe",
        stderr: "pipe",
      }),
      0,
      "git init",
    );
    const proc = Bun.spawn(scriptArgv(SCRIPT, ...args), {
      cwd: tree,
      env: { ...env, CLAUDECODE: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, stderr, exitCode };
  }

  it("refuses both flags together with the usage line, printing no report", async () => {
    const run = await runArm([
      "42",
      "--mode",
      "print",
      "--targeted-checks",
      "--no-targeted-checks",
    ]);
    expectSpawnExit(run, 2);
    expect(run.stderr).toContain("contradict each other");
    expect(run.stdout).toBe("");
  });

  it("forwards the flag and reports it, from the real command", async () => {
    const run = await runArm(["42", "--mode", "print", "--targeted-checks"]);
    expectSpawnExit(run, 0);
    const report = JSON.parse(run.stdout) as ArmReport;
    expect(report.status).toBe("print");
    expect(ARGS(report)).toContain("--targeted-checks");
    expect(report.targetedChecks.asked).toBe("opt-in");
    expect(run.stderr).toContain(
      "targeted checks: opt-in asked, the drive's choice not seen yet (--targeted-checks, taken up by the driver as it starts)",
    );
  });
});
