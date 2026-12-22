/**
 * drive-pr suite: a drive opted in to the targeted local checks
 * (`--targeted-checks`) hands every pass `JIG_TARGETED_CHECKS=1`, records the
 * choice with the drive, and never writes a dispatcher launch id; Jig's gate
 * command takes the targeted form on the environment such a pass gets.
 */

import { describe, expect, it } from "bun:test";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { withoutLeakyGitEnv } from "../../../plugin/shared/guarded-git-spawn.ts";
import { CATALOG } from "../../../scripts/change-areas.ts";
import { gateRun } from "../../../scripts/gates.ts";
import {
  REPO_ROOT,
  SCRIPTS,
  gitCleanEnv,
  scratchClean,
  useDrivePrSuite,
  writeFixture as rawFixture,
} from "./drive-pr-harness.ts";
import { runDriveIn } from "./drive-loop-harness.ts";
import { readState } from "./state-rows.ts";

useDrivePrSuite();

const DISPATCHED = "20261219T000000Z-abcdef12";

/**
 * A pass that appends its session markers to `$PASS_ENV_FILE`, one line per
 * spawn, never its inherited environment: the test asserts only the markers.
 * It names PR 999 as every pass must.
 */
const PASS_ENV = [
  "sh",
  "-c",
  [
    `printf '%s|%s|%s|%s\\n' "\${JIG_TARGETED_CHECKS+x}" "\${JIG_TARGETED_CHECKS-}" "\${JIG_LAUNCH-}" "\${JIG_DISPATCHED_FROM-}" >> "$PASS_ENV_FILE"`,
    ": pass for 999",
  ].join("\n"),
];

/** What a launch's variables are when a test does not name them: none, whatever the runner's own are. */
const NO_LINE = { JIG_LAUNCH: "", JIG_DISPATCHED_FROM: "" };

function fixture() {
  return rawFixture(
    { threads: [{ id: "PRRT_a", path: "a.ts", bot: true }] },
    scratchClean.dir,
  );
}

/** Every pass's session markers from `file`, in spawn order. */
function readPasses(file: string): Array<Record<string, string>> {
  try {
    return readFileSync(file, "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => {
        const [hasChecks, checks, launch, dispatched] = line.split("|");
        const pass: Record<string, string> = {};
        if (hasChecks === "x") pass.JIG_TARGETED_CHECKS = checks ?? "";
        if (launch) pass.JIG_LAUNCH = launch;
        if (dispatched) pass.JIG_DISPATCHED_FROM = dispatched;
        return pass;
      });
  } catch {
    // No pass ran: the caller asserts it.
    return [];
  }
}

/** One driver of the fixture; `flags` are its own, `env` the driver's parent's. */
async function driveWith(
  f: { dir: string; stateDir: string },
  flags: string[],
  env: Record<string, string> = {},
  rounds = 1,
) {
  const out = mkdtempSync(join(tmpdir(), "targeted-checks-"));
  const file = join(out, "pass-env");
  const run = await runDriveIn(
    f.dir,
    f.stateDir,
    [
      "--no-head-sync",
      "--max-rounds",
      String(rounds),
      ...flags,
      "--",
      ...PASS_ENV,
    ],
    undefined,
    {
      env: {
        DRIVE_PR_STALL_ROUNDS: "0",
        PASS_ENV_FILE: file,
        ...NO_LINE,
        JIG_TARGETED_CHECKS: "",
        ...env,
      },
    },
  );
  const passes = readPasses(file);
  rmSync(out, { recursive: true, force: true });
  return { ...run, pass: passes.at(-1) ?? null, passes };
}

/** The recorded choice in the drive state. */
function stored(stateDir: string): unknown {
  return (readState(stateDir, "999") as { targetedChecks?: unknown } | null)
    ?.targetedChecks;
}

/** A repository whose one change, against origin/main, is a source file, under `config`. */
function gateRepository(config: string): string {
  const root = mkdtempSync(join(tmpdir(), "targeted-gate-repo-"));
  const git = (...args: string[]) =>
    expectSpawnExit(
      Bun.spawnSync(
        ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
        { cwd: root, env: withoutLeakyGitEnv(process.env) },
      ),
      0,
      `git ${args.join(" ")}`,
    );
  const files: Record<string, string> = {
    ".config/jig.yaml": config,
    "lib/thing.ts": "export const thing = 1;\n",
    "lib/thing.test.ts": "",
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  copyFileSync(join(REPO_ROOT, CATALOG), join(root, CATALOG));
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  writeFileSync(join(root, "lib/thing.ts"), "export const thing = 2;\n");
  return root;
}

/**
 * A pass's environment as the gate command sees it: the suite's clean base
 * plus the session markers the pass captured, less this suite's own
 * configuration overlays and CI markers, so the repository under test decides.
 */
function gateEnv(pass: Record<string, string>) {
  const excluded =
    /^(?:CI|GITHUB_ACTIONS|JIG_OVERLAY|JIG__.*|JIG_GATES_.*|JIG_REVIEW_TRIAGE_CONFIG|JIG_TARGETED_CHECKS|JIG_LAUNCH|JIG_DISPATCHED_FROM)$/;
  const base = Object.fromEntries(
    Object.entries(gitCleanEnv()).filter(([name]) => !excluded.test(name)),
  );
  return { ...base, ...pass };
}

/** A pass that lists the live drives while it runs, into `$LIST_FILE`. */
const PASS_LIST = [
  "sh",
  "-c",
  `bun "$DRIVES_TS" --json > "$LIST_FILE"; : pass for 999`,
];

describe("drive.ts --targeted-checks", () => {
  it("shows the choice on the driver's claim in the drives.ts listing while its pass runs", async () => {
    for (const [flags, expected] of [
      [["--targeted-checks"], true],
      [[], false],
    ] as const) {
      const f = fixture();
      const out = mkdtempSync(join(tmpdir(), "targeted-checks-list-"));
      const file = join(out, "list.json");
      const run = await runDriveIn(
        f.dir,
        f.stateDir,
        ["--no-head-sync", "--max-rounds", "1", ...flags, "--", ...PASS_LIST],
        undefined,
        {
          env: {
            DRIVE_PR_STALL_ROUNDS: "0",
            DRIVES_TS: join(SCRIPTS, "drives.ts"),
            LIST_FILE: file,
            ...NO_LINE,
            JIG_TARGETED_CHECKS: "",
          },
        },
      );
      expectSpawnExit({ ...run, stdout: null }, 6);
      const rows = (
        JSON.parse(readFileSync(file, "utf8")) as {
          rows: Array<{
            kind: string;
            key: string;
            state: string;
            diag?: { targetedChecks?: boolean };
          }>;
        }
      ).rows;
      const mine = rows.find((r) => r.kind === "pr" && r.key === "999");
      expect(mine?.state).toBe("live");
      expect(mine?.diag?.targetedChecks).toBe(expected);
      rmSync(out, { recursive: true, force: true });
    }
  }, 60_000);

  it("hands every pass the variable, keeps the launch the driver's own, and the gate command takes the targeted form naming the opt-in", async () => {
    const f = fixture();
    const r = await driveWith(f, ["--targeted-checks"], {}, 2);
    expectSpawnExit({ ...r, stdout: null }, 6);
    expect(r.passes.length).toBeGreaterThanOrEqual(2);
    for (const pass of r.passes) {
      expect(pass.JIG_TARGETED_CHECKS).toBe("1");
      // No dispatcher launch id is written for a drive nobody dispatched.
      expect(pass.JIG_LAUNCH).toMatch(/^drive-pr 999 driver \d+$/);
      expect(pass.JIG_DISPATCHED_FROM ?? "").toBe("");
    }
    expect(r.stderr).toContain(
      "targeted local checks: on (--targeted-checks); passes carry JIG_TARGETED_CHECKS",
    );
    expect(stored(f.stateDir)).toBe(true);

    const root = gateRepository("gates:\n  dispatch_fast: true\n");
    try {
      const run = gateRun(false, undefined, root, gateEnv(r.pass ?? {}));
      expect(run.dispatch).toBe(true);
      expect(run.optedIn).toBe(true);
      expect(run.notes.join("\n")).toContain(
        "this drive opted in to the targeted local checks",
      );
      expect(run.notes).toContain("targeted gates: 0 test files left to CI");
      expect(run.notes.join("\n")).not.toContain("dispatch gates");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  it("without the flag the pass has no variable and the gate command keeps the manual selection", async () => {
    const f = fixture();
    const r = await driveWith(f, []);
    expectSpawnExit({ ...r, stdout: null }, 6);
    expect(r.pass).not.toBeNull();
    expect(r.pass && "JIG_TARGETED_CHECKS" in r.pass).toBe(false);
    expect(stored(f.stateDir)).toBeUndefined();
    expect(r.stderr).toContain("targeted local checks: off (not asked for)");

    const root = gateRepository("gates:\n  dispatch_fast: true\n");
    try {
      const run = gateRun(false, undefined, root, gateEnv(r.pass ?? {}));
      expect(run.dispatch).toBe(false);
      expect(run.notes).toEqual([
        "manual gates: areas formal-proofs, shared-lib",
        "manual gates: tests ./lib/ ./tools/formal/",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  it("never passes on a variable that reached the driver from its parent", async () => {
    const f = fixture();
    const r = await driveWith(f, [], { JIG_TARGETED_CHECKS: "1" });
    expectSpawnExit({ ...r, stdout: null }, 6);
    expect(r.pass).not.toBeNull();
    expect(r.pass && "JIG_TARGETED_CHECKS" in r.pass).toBe(false);
    expect(stored(f.stateDir)).toBeUndefined();
  }, 60_000);

  it("keeps the choice across a restart without the flag, and a later --no-targeted-checks withdraws it", async () => {
    const f = fixture();
    expectSpawnExit(
      { ...(await driveWith(f, ["--targeted-checks"])), stdout: null },
      6,
    );
    const again = await driveWith(f, [], {}, 2);
    expect(again.pass?.JIG_TARGETED_CHECKS).toBe("1");
    expect(again.stderr).toContain(
      "targeted local checks: on (recorded with the drive)",
    );
    expect(stored(f.stateDir)).toBe(true);

    const withdrawn = await driveWith(f, ["--no-targeted-checks"], {}, 3);
    expect(withdrawn.pass).not.toBeNull();
    expect(withdrawn.pass && "JIG_TARGETED_CHECKS" in withdrawn.pass).toBe(
      false,
    );
    expect(withdrawn.stderr).toContain(
      "targeted local checks: off (--no-targeted-checks)",
    );
    expect(stored(f.stateDir)).toBeUndefined();

    const after = await driveWith(f, [], {}, 4);
    expect(after.pass && "JIG_TARGETED_CHECKS" in after.pass).toBe(false);
  }, 120_000);

  it("leaves a dispatcher's launch as it is: the targeted run then names the dispatch, not the opt-in", async () => {
    const f = fixture();
    const r = await driveWith(f, ["--targeted-checks"], {
      JIG_LAUNCH: DISPATCHED,
    });
    expect(r.pass?.JIG_LAUNCH).toBe(DISPATCHED);
    expect(r.pass?.JIG_DISPATCHED_FROM).toBe(DISPATCHED);
    expect(r.pass?.JIG_TARGETED_CHECKS).toBe("1");
    const root = gateRepository("gates:\n  dispatch_fast: true\n");
    try {
      const run = gateRun(false, undefined, root, gateEnv(r.pass ?? {}));
      expect(run.dispatch).toBe(true);
      expect(run.optedIn).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  it("refuses both flags at once, runs no pass and records nothing", async () => {
    const f = fixture();
    const r = await driveWith(f, ["--targeted-checks", "--no-targeted-checks"]);
    expectSpawnExit({ ...r, stdout: null }, 2);
    expect(r.stderr).toContain("contradict each other");
    expect(r.pass).toBeNull();
    expect(stored(f.stateDir)).toBeUndefined();
  }, 60_000);

  it("records nothing on a dry run, which runs no pass", async () => {
    const f = fixture();
    const r = await driveWith(f, ["--targeted-checks", "--dry-run"]);
    expect(r.pass).toBeNull();
    expect(stored(f.stateDir)).toBeUndefined();
    expect(r.stderr).toContain("targeted local checks: on (--targeted-checks)");
  }, 60_000);
});
