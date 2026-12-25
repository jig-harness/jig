// Acceptance coverage for dispatched gates (#3545, #3366):
// - package gate on package/toolchain changes (catches dropped replay
//   obligation and illegal cross-boundary import locally within the stage
//   bound; 5 s on a quiet developer machine);
// - changed-file ratchet (catches source-size growth locally, same bound);
// - audit finding caught locally in a dispatched round (#3366);
// - multi-hop test reach selection (2+ imports) under the cap;
// - bounded parallel workers (> 1 when multiple files) holding a worker-sized
//   share of the host's test lock.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  closeSync,
  constants,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expectSpawnExit } from "../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../lib/test-helpers/windows-skip.ts";
import { identityOf, reapOwnedIdentities } from "../lib/test-reap-children.ts";
import { readBounded } from "../lib/tree-root.ts";
import { processTable } from "../plugin/shared/process-table.ts";
import { git as runGit } from "../tools/plugin/artifact.ts";
import {
  CLEANUP_BUDGET_MS,
  endWithDescendantGroups,
} from "../tools/packages/child.ts";
import {
  commitAll,
  copyWorkspace,
  scratchWorkspace,
} from "../tools/packages/scratch-workspace.ts";
import {
  affectsPackages,
  dispatchSelection,
  dispatchTestPaths,
  dispatchWorkers,
} from "./dispatch-gates.ts";
import {
  boundOutputHolders,
  checkOutputHolderProbe,
  outputHolders,
} from "./dispatch-output-holders.ts";
import { dispatchPlan, gateRun, omittedDispatchChecks } from "./gates.ts";

const repoRoot = join(import.meta.dirname, "..");
const LAUNCH = {
  JIG_LAUNCH: "20261218T000000Z-deadbeef",
  JIG_HOME: process.env.JIG_HOME,
};
const DISPATCHED_DRIVE = {
  JIG_LAUNCH: "drive-pr 3355 driver 2",
  JIG_DISPATCHED_FROM: LAUNCH.JIG_LAUNCH,
  JIG_HOME: process.env.JIG_HOME,
};
// How long a dispatched stage may take on any host: it ends rather than
// waiting on something. Wall-clock time on a loaded or throttled host (a slow
// CI runner, a host running several suites) is several times a quiet
// machine's, so the developer target of #3545, five seconds on a quiet
// developer machine, is checked only on request: JIG_STAGE_BUDGET_MS=5000.
const STAGE_BOUND_MS = 120_000;
const STAGE_BUDGET_MS = stageBudgetMs(process.env.JIG_STAGE_BUDGET_MS);
// A stage test's own limit: the stage bound plus the git work around it, so a
// slow stage fails on the test's named assertion, not on the runner's limit.
const STAGE_SETUP_RESERVE_MS = 30_000;
const STAGE_TEST_TIMEOUT_MS = STAGE_BUDGET_MS + STAGE_SETUP_RESERVE_MS;

function stageBudgetMs(value: string | undefined): number {
  if (value === undefined || value === "") return STAGE_BOUND_MS;
  const ms = Number(value);
  if (!Number.isSafeInteger(ms) || ms <= 0)
    throw new Error(`JIG_STAGE_BUDGET_MS must be a positive integer: ${value}`);
  return ms;
}
// The scratch build is a full package build, not the incremental work the
// stage budgets measure: it outlives Bun's five-second hook deadline under
// CPU contention. The warm-up gets what the workspace preparation leaves of
// the hook's deadline, less a reserve for ending it and reporting.
const SCRATCH_HOOK_TIMEOUT_MS = 480_000;
const SCRATCH_REPORT_RESERVE_MS = 30_000;
// How long the package runner may take to end its trees once terminated:
// larger than `CLEANUP_BUDGET_MS` so the runner finishes its own bounded
// cleanup before the watchdog steps in to end the whole tree.
const WARM_KILL_GRACE_MS = CLEANUP_BUDGET_MS + 5_000;
// How long ending what an exited runner left in the workspace may take. With
// the kill grace, the watchdog's cleanup and the drain grace it fits in
// `SCRATCH_REPORT_RESERVE_MS`.
const ORPHAN_BUDGET_MS = 10_000;

const scratchDirs: string[] = [];
// Copies tests are done with go while later tests run: the teardown, bound by
// the hook deadline, removes only what the last tests read and awaits the rest.
const removals: Promise<void>[] = [];
afterAll(async () => {
  // All settle before a failure is thrown: the scope release races none.
  const results = await Promise.allSettled([
    ...scratchDirs.map((dir) => rm(dir, { recursive: true, force: true })),
    ...removals,
  ]);
  const failed = results.find((r) => r.status === "rejected");
  if (failed?.status === "rejected") throw failed.reason;
});

/** Starts removing `dir`, a scratch directory no test reads again. */
function removeInBackground(dir: string): void {
  const index = scratchDirs.indexOf(dir);
  if (index !== -1) scratchDirs.splice(index, 1);
  const removal = rm(dir, { recursive: true, force: true });
  removal.catch(() => undefined); // The teardown reports it.
  removals.push(removal);
}

function writeFixture(root: string, path: string, text: string): void {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

/** Open the writer without blocking, then switch to a blocking reader. */
function openOutputPipe(path: string): { read: number; write: number } {
  const opening = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const write = openSync(path, constants.O_WRONLY);
    try {
      return { read: openSync(path, constants.O_RDONLY), write };
    } catch (error) {
      closeSync(write);
      throw error;
    }
  } finally {
    closeSync(opening);
  }
}

/**
 * Reap holders after the runner has exited, even if they detached and
 * changed directory before the runner could observe them. Each holder
 * observation is bracketed by creation-identity snapshots. Take a fresh
 * observation after each reap for a pipe passed on during cleanup.
 */
async function endOrphans(
  paths: readonly string[],
): Promise<string | undefined> {
  const deadline = performance.now() + ORPHAN_BUDGET_MS;
  const left = (): number => Math.max(0, deadline - performance.now());
  const table = (seconds = left() / 1000) => {
    const timeout = Math.min(seconds, left() / 1000);
    return timeout > 0
      ? processTable(timeout, "UTC", true)
      : Promise.resolve(null);
  };
  try {
    while (left() >= 1) {
      const snapshotStartedAt = Date.now();
      const before = await table();
      if (before === null) return "the process table could not be read";
      if (left() < 1) break;
      const pids = outputHolders(paths, Math.ceil(left()));
      if (pids.length === 0) return undefined;
      const after = await table();
      if (after === null) return "the process table could not be read";
      const targets = boundOutputHolders(
        before,
        pids,
        after,
        snapshotStartedAt,
      );
      if (targets.length > 0)
        await reapOwnedIdentities(targets, { table, timeoutMs: left() });
    }
    return `output pipe holders could not be cleared within ${ORPHAN_BUDGET_MS} ms`;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/**
 * Build every package of the workspace copy `ws` within `budgetMs`. The
 * package runner's own deadline is the primary one: it ends Turborepo with
 * its tasks and prints what they wrote. The runner starts Turborepo twice (the
 * plan, then the run), so each start gets two fifths of the budget and the
 * runner's own work the rest. A runner that still outlives the budget is
 * terminated, which also ends its trees within `CLEANUP_BUDGET_MS`; if it
 * still has not exited after `killGraceMs`, the watchdog ends the runner's
 * whole descendant tree (including any groups already stopped during cleanup)
 * and `readBounded` caps how long stray descendants may hold stdout or stderr.
 * A stream still held then fails the warm-up whatever the runner's exit code,
 * after `endOrphans` has ended the remaining output pipe holders.
 */
async function warmPackages(
  ws: string,
  budgetMs: number,
  {
    commandMs = budgetMs * 0.4,
    killGraceMs = WARM_KILL_GRACE_MS,
    env = process.env,
  }: {
    commandMs?: number;
    killGraceMs?: number;
    env?: Record<string, string | undefined>;
  } = {},
): Promise<void> {
  if (budgetMs <= 0)
    throw new Error("the scratch preparation left no time to warm packages");
  checkOutputHolderProbe();
  const output = mkdtempSync(join(tmpdir(), "jig-dispatch-output-"));
  const paths = [join(output, "stdout"), join(output, "stderr")];
  const pipes: ReturnType<typeof openOutputPipe>[] = [];
  try {
    expectSpawnExit(
      Bun.spawnSync(["mkfifo", ...paths], { timeout: 1_000 }),
      0,
      "create warm-up pipes",
    );
    for (const path of paths) pipes.push(openOutputPipe(path));
    const [stdout, stderr] = pipes;
    if (!stdout || !stderr) throw new Error("warm-up pipes were not opened");
    await runWarmPackages(
      ws,
      budgetMs,
      commandMs,
      killGraceMs,
      env,
      paths,
      stdout,
      stderr,
    );
  } finally {
    for (const pipe of pipes) {
      closeSync(pipe.read);
      if (pipe.write !== -1) closeSync(pipe.write);
    }
    rmSync(output, { recursive: true, force: true });
  }
}

async function runWarmPackages(
  ws: string,
  budgetMs: number,
  commandMs: number,
  killGraceMs: number,
  env: Record<string, string | undefined>,
  paths: readonly string[],
  out: ReturnType<typeof openOutputPipe>,
  err: ReturnType<typeof openOutputPipe>,
): Promise<void> {
  // The script itself, not `bun run packages`: the signal must reach it.
  // Detached so `warm.pid` leads its own process group and the
  // watchdog can end the whole descendant tree if `warm` outlives its grace.
  const warm = Bun.spawn(
    [process.execPath, "tools/packages/check.ts", "--all"],
    {
      cwd: ws,
      env: {
        ...env,
        JIG_COMMAND_TIMEOUT_SEC: String(commandMs / 1000),
        // Under GitHub Actions Turborepo holds a task's output until the task
        // ends, so a stalled task's output would be lost.
        GITHUB_ACTIONS: undefined,
      },
      detached: true,
      stdout: out.write,
      stderr: err.write,
    },
  );
  for (const pipe of [out, err]) {
    closeSync(pipe.write);
    pipe.write = -1;
  }
  let label = "warm scratch packages";
  let kill: ReturnType<typeof setTimeout> | undefined;
  const endWarmTree = (): void => {
    if (warm.exitCode !== null || warm.signalCode !== null) return;
    const cleanupError = endWithDescendantGroups(warm.pid, "SIGKILL");
    if (cleanupError !== undefined)
      label += ` (cleanup error: ${cleanupError})`;
  };
  const terminate = setTimeout(() => {
    label += ` (stopped at the outer deadline of ${budgetMs} ms)`;
    warm.kill("SIGTERM");
    kill = setTimeout(() => {
      if (warm.exitCode !== null || warm.signalCode !== null) return;
      label += ` (killed after ${killGraceMs} ms grace)`;
      endWarmTree();
    }, killGraceMs);
  }, budgetMs);
  const exited = warm.exited.finally(() => {
    clearTimeout(terminate);
    clearTimeout(kill);
  });
  try {
    const [stdout, stderr] = await Promise.all([
      readBounded(Bun.file(out.read).stream(), exited),
      readBounded(Bun.file(err.read).stream(), exited),
      exited,
    ]);
    const complete = stdout.complete && stderr.complete;
    if (!complete) {
      label += " (output streams stayed open past drain grace)";
      const cleanupError = await endOrphans(paths);
      if (cleanupError !== undefined)
        label += ` (cleanup error: ${cleanupError})`;
    }
    expectSpawnExit(
      { exitCode: warm.exitCode, stdout: stdout.text, stderr: stderr.text },
      0,
      label,
    );
    if (!complete)
      throw new Error(
        `${label}: exit 0 with incomplete output\n${stdout.text}\n${stderr.text}`,
      );
  } finally {
    clearTimeout(terminate);
    clearTimeout(kill);
    endWarmTree();
  }
}

const STALL_MARK = "stalled task started";

/** A package task that records its pid and its child's, then never ends in time. */
function stalledTask(pids: string): string {
  return `import { appendFileSync } from "node:fs";
const child = Bun.spawn(["sleep", "120"]);
appendFileSync(${JSON.stringify(pids)}, \`\${process.pid} \${child.pid}\\n\`);
console.log(${JSON.stringify(STALL_MARK)});
await child.exited;
`;
}

test("affectsPackages triggers on packages/, tools/packages/, and shared package toolchain files", () => {
  expect(affectsPackages(["packages/app/src/display.ts"])).toBe(true);
  expect(affectsPackages(["packages/boundaries.json"])).toBe(true);
  expect(affectsPackages(["tools/packages/select.ts"])).toBe(true);
  expect(affectsPackages(["package.json"])).toBe(true);
  expect(affectsPackages(["tsconfig.json"])).toBe(true);
  expect(affectsPackages([".config/change-areas.yaml"])).toBe(true);
  // What picks the comparison base of the package check schedules it too.
  for (const file of [
    "lib/base-ref.ts",
    "plugin/shared/consumer.ts",
    "plugin/shared/config-layers.ts",
    "plugin/shared/guarded-git-spawn.ts",
  ])
    expect(affectsPackages([file])).toBe(true);
  expect(affectsPackages(["scripts/gates.ts", "docs/LIFECYCLE.md"])).toBe(
    false,
  );
});

test("targeted selection includes a test that reaches the change through two imports", () => {
  const root = mkdtempSync(join(tmpdir(), "jig-dispatch-two-hop-"));
  scratchDirs.push(root);
  const files: Record<string, string> = {
    ".config/jig.yaml": "gates:\n  dispatch_fast: true\n",
    "src/leaf.ts": "export const leaf = 1;\n",
    "src/middle.ts":
      'import { leaf } from "./leaf.ts";\nexport const mid = leaf + 1;\n',
    "tests/two-hop.test.ts":
      'import { mid } from "../src/middle.ts";\nconsole.log(mid);\n',
    "tests/unrelated.test.ts": "export const ok = true;\n",
  };
  for (const [path, text] of Object.entries(files))
    writeFixture(root, path, text);
  runGit(root, ["init", "-q"]);
  commitAll(root, "base");
  runGit(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);

  writeFileSync(join(root, "src/leaf.ts"), "export const leaf = 2;\n");

  const selection = dispatchTestPaths(root);
  expect(selection.tests).toEqual(["tests/two-hop.test.ts"]);
  expect(selection.leftToCi).toBe(0);
});

/**
 * A repository whose integration branch has diverged from `main` by a change
 * of its own, and a branch off the integration branch with one change more.
 */
function divergedIntegrationBranch(config: string): string {
  const root = mkdtempSync(join(tmpdir(), "jig-dispatch-base-"));
  scratchDirs.push(root);
  writeFixture(root, ".config/jig.yaml", config);
  writeFixture(root, "src/shared.ts", "export const shared = 1;\n");
  writeFixture(
    root,
    "tests/shared.test.ts",
    'import { shared } from "../src/shared.ts";\nconsole.log(shared);\n',
  );
  writeFixture(root, "src/leaf.ts", "export const leaf = 1;\n");
  writeFixture(
    root,
    "tests/leaf.test.ts",
    'import { leaf } from "../src/leaf.ts";\nconsole.log(leaf);\n',
  );
  runGit(root, ["init", "-q"]);
  commitAll(root, "main");
  runGit(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
  writeFileSync(join(root, "src/shared.ts"), "export const shared = 2;\n");
  commitAll(root, "integration branch work");
  runGit(root, ["update-ref", "refs/remotes/origin/hub-1.0", "HEAD"]);
  writeFileSync(join(root, "src/leaf.ts"), "export const leaf = 2;\n");
  commitAll(root, "the pull request");
  return root;
}

const NO_USER_LAYER = { JIG_HOME: process.env.JIG_HOME, JIG_USER_LAYER: "off" };

test("targeted selection diffs against origin/main when no base is named", () => {
  const root = divergedIntegrationBranch("gates:\n  dispatch_fast: true\n");
  const selection = dispatchSelection(root, NO_USER_LAYER);
  expect(selection.changed.sort()).toEqual(["src/leaf.ts", "src/shared.ts"]);
  expect(selection.tests).toEqual([
    "tests/leaf.test.ts",
    "tests/shared.test.ts",
  ]);
});

test("targeted selection diffs against the base DRIVE_PR_BASE_BRANCH names", () => {
  const root = divergedIntegrationBranch("gates:\n  dispatch_fast: true\n");
  const selection = dispatchSelection(root, {
    ...NO_USER_LAYER,
    DRIVE_PR_BASE_BRANCH: "hub-1.0",
  });
  expect(selection.changed).toEqual(["src/leaf.ts"]);
  expect(selection.tests).toEqual(["tests/leaf.test.ts"]);
});

test("targeted selection diffs against the base repository.base_branch names", () => {
  const root = divergedIntegrationBranch(
    "gates:\n  dispatch_fast: true\nrepository:\n  base_branch: hub-1.0\n",
  );
  const selection = dispatchSelection(root, NO_USER_LAYER);
  expect(selection.changed).toEqual(["src/leaf.ts"]);
  expect(selection.tests).toEqual(["tests/leaf.test.ts"]);
});

test("a dispatched run's targeted test stage diffs against the base DRIVE_PR_BASE_BRANCH names", () => {
  const root = divergedIntegrationBranch("gates:\n  dispatch_fast: true\n");
  const testStage = (extra: Record<string, string>) => {
    const run = gateRun(false, undefined, root, {
      ...DISPATCHED_DRIVE,
      JIG_USER_LAYER: "off",
      ...extra,
    });
    expect(run.dispatch).toBe(true);
    return run.stages
      .map((stage) => stage.name)
      .find((name) => name.startsWith("bun scripts/test.ts"));
  };
  expect(testStage({})).toContain("./tests/shared.test.ts");
  const named = testStage({ DRIVE_PR_BASE_BRANCH: "hub-1.0" });
  expect(named).toContain("./tests/leaf.test.ts");
  expect(named).not.toContain("./tests/shared.test.ts");
});

function cleanLockEnv(): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || /^(CI|RESOURCE_LOCK_BYPASS|LOCK_[A-Z_]+)$/.test(k))
      continue;
    out[k] = v;
  }
  return out;
}

function overlapTestSource(mine: string, peer: string): string {
  if (process.platform === "win32")
    return 'import { expect, test } from "bun:test"; test("ok", () => expect(true).toBe(true));\n';
  return `import { expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
test("parallel overlap", async () => {
  writeFileSync(${JSON.stringify(mine)}, "1");
  const deadline = performance.now() + 5_000;
  while (!existsSync(${JSON.stringify(peer)}) && performance.now() < deadline) {
    await Bun.sleep(10);
  }
  expect(existsSync(${JSON.stringify(peer)})).toBe(true);
});
`;
}

test("dispatchWorkers bounds workers and sizes LOCK_RUN_COST on the targeted stage", () => {
  expect(dispatchWorkers(1, "linux")).toBe(1);
  expect(dispatchWorkers(2, "linux")).toBe(2);
  expect(dispatchWorkers(3, "linux")).toBe(3);
  expect(dispatchWorkers(4, "linux")).toBe(4);
  expect(dispatchWorkers(20, "linux")).toBe(4);
  expect(dispatchWorkers(10, "win32")).toBe(1);

  const stage = dispatchPlan(
    ["a.test.ts", "b.test.ts", "c.test.ts"],
    { PATH: process.env.PATH },
    { platform: "linux" },
  ).at(-1);
  expect(stage).toBeDefined();
  if (!stage || !("command" in stage))
    throw new Error("expected command stage");
  expect(stage.command).toContain("--parallel=3");
  expect(stage.env?.LOCK_RUN_COST).toBe("3");
  expect(stage.env?.RESOURCE_LOCK_BYPASS).toBeUndefined();
});

test("targeted run respects the host heavy lock and runs files in parallel when free", () => {
  const lockRoot = mkdtempSync(join(tmpdir(), "jig-dispatch-lock-"));
  scratchDirs.push(lockRoot);
  const lockFile = join(lockRoot, "jig-lock.heavy");
  if (process.platform === "win32")
    writeFileSync(lockFile, String(process.pid));
  else symlinkSync(String(process.pid), lockFile);

  const contendedEnv = cleanLockEnv();
  const lockedStage = dispatchPlan(["a.test.ts", "b.test.ts"], {
    ...contendedEnv,
    LOCK_ROOT: lockRoot,
    LOCK_TIMEOUT: "0",
    LOCK_SLOTS: "1",
  }).at(-1);
  if (!lockedStage || !("command" in lockedStage))
    throw new Error("expected locked command stage");
  const expectedWorkers = process.platform === "win32" ? 1 : 2;
  expect(lockedStage.env?.LOCK_RUN_COST).toBe(String(expectedWorkers));
  const result = Bun.spawnSync([process.execPath, ...lockedStage.command], {
    cwd: repoRoot,
    env: lockedStage.env ?? {},
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(result, 3, "contended targeted run must respect heavy lock");
  expect(result.stderr.toString()).toContain("could not acquire lock 'heavy'");

  rmSync(lockFile, { force: true });
  const twoFiles = mkdtempSync(join(tmpdir(), "jig-dispatch-parallel-"));
  scratchDirs.push(twoFiles);
  const markerOne = join(twoFiles, "started-one");
  const markerTwo = join(twoFiles, "started-two");
  writeFileSync(
    join(twoFiles, "one.test.ts"),
    overlapTestSource(markerOne, markerTwo),
  );
  writeFileSync(
    join(twoFiles, "two.test.ts"),
    overlapTestSource(markerTwo, markerOne),
  );
  const freeStage = dispatchPlan(["one.test.ts", "two.test.ts"], {
    ...contendedEnv,
    LOCK_ROOT: lockRoot,
    LOCK_TIMEOUT: "10",
  }).at(-1);
  if (!freeStage || !("command" in freeStage))
    throw new Error("expected free command stage");
  const scriptPath = join(repoRoot, "scripts/test.ts");
  const ran = Bun.spawnSync(
    [process.execPath, scriptPath, ...freeStage.command.slice(1)],
    {
      cwd: twoFiles,
      env: freeStage.env ?? {},
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  expectSpawnExit(ran, 0, "targeted parallel run under free lock");
});

test.skipIf(
  skipsOnWindows("process-lifecycle", "needs sleep and POSIX process groups"),
)(
  "warmPackages watchdog ends already-stopped descendant groups when the runner outlives its grace",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "jig-dispatch-warm-stopped-"));
    scratchDirs.push(root);
    const pidFile = join(root, "child.pid");
    const stoppedFile = join(root, "stopped");
    writeFixture(
      root,
      "tools/packages/check.ts",
      `import { writeFileSync } from "node:fs";
const child = Bun.spawn(["sleep", "60"], {
  detached: true,
  stdio: ["ignore", "ignore", "ignore"],
});
writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
process.on("SIGTERM", () => {
  process.kill(-child.pid, "SIGSTOP");
  writeFileSync(${JSON.stringify(stoppedFile)}, "1");
});
setInterval(() => undefined, 60_000);
`,
    );
    let childPid: number | undefined;
    try {
      const failure = await warmPackages(root, 1_500, {
        killGraceMs: 1_000,
      }).then(
        () => "the warm-up passed",
        (error: unknown) => String(error),
      );
      expect(failure).toContain("stopped at the outer deadline of 1500 ms");
      expect(failure).toContain("killed after 1000 ms grace");
      expect(existsSync(stoppedFile)).toBe(true);
      childPid = Number(readFileSync(pidFile, "utf8").trim());
      expect(childPid).toBeGreaterThan(0);
      const deadline = performance.now() + 5_000;
      while (
        (await identityOf(childPid)) !== null &&
        performance.now() < deadline
      )
        await Bun.sleep(50);
      expect(await identityOf(childPid)).toBeNull();
    } finally {
      if (childPid && childPid > 0) {
        try {
          process.kill(-childPid, "SIGKILL");
        } catch {
          // Already exited.
        }
      }
    }
  },
  30_000,
);

test
  .skipIf(
    skipsOnWindows("process-lifecycle", "needs sleep and detached descendants"),
  )
  .each([0, 1])(
  "warmPackages ends a detached descendant outside the workspace holding one output pipe after exit %i",
  async (exitCode) => {
    const root = mkdtempSync(join(tmpdir(), "jig-dispatch-warm-stdio-"));
    scratchDirs.push(root);
    const pidFile = join(root, "child.pid");
    writeFixture(
      root,
      "tools/packages/check.ts",
      `import { writeFileSync } from "node:fs";
const child = Bun.spawn(["sleep", "60"], {
  detached: true,
  cwd: "..",
  stdout: ${JSON.stringify(exitCode === 0 ? "inherit" : "ignore")},
  stderr: ${JSON.stringify(exitCode === 1 ? "inherit" : "ignore")},
});
writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
child.unref();
process.exit(${exitCode});
`,
    );
    let childPid: number | undefined;
    let guard: ReturnType<typeof setTimeout> | undefined;
    try {
      const outcome = await Promise.race([
        warmPackages(root, 5_000).then(
          () => "the warm-up passed",
          (error: unknown) => String(error),
        ),
        new Promise<string>((resolve) => {
          guard = setTimeout(
            () => resolve("warmPackages hung on stdio"),
            20_000,
          );
        }),
      ]);
      childPid = Number(readFileSync(pidFile, "utf8").trim());
      expect(outcome).not.toBe("warmPackages hung on stdio");
      expect(outcome).toContain("output streams stayed open past drain grace");
      expect(outcome).not.toContain("cleanup error");
      expect(childPid).toBeGreaterThan(0);
      expect(await identityOf(childPid)).toBeNull();
    } finally {
      clearTimeout(guard);
      if (childPid && childPid > 0) {
        try {
          process.kill(-childPid, "SIGKILL");
        } catch {
          // Already exited.
        }
      }
    }
  },
  30_000,
);

describe.skipIf(
  skipsOnWindows(
    "file-system",
    "the scratch workspace links packages and modules as symlinks",
  ),
)("dispatched package, ratchet and audit checks on a scratch workspace", () => {
  let ws: string;

  function resetToMain(branchName: string): void {
    runGit(ws, ["checkout", "-q", "-f", "main"]);
    runGit(ws, ["clean", "-fdq"]);
    runGit(ws, ["checkout", "-q", "-B", branchName]);
  }

  function runStageCaptured(
    stage: {
      name: string;
      command: string[];
      env?: Record<string, string | undefined>;
    },
    stageEnv?: Record<string, string | undefined>,
  ) {
    const t0 = performance.now();
    const spawn = Bun.spawnSync([process.execPath, ...stage.command], {
      cwd: ws,
      env: stageEnv ?? stage.env ?? process.env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const elapsedMs = performance.now() - t0;
    const text = `${spawn.stdout.toString()}${spawn.stderr.toString()}`;
    // Ends rather than waits on something, on any host (STAGE_BOUND_MS).
    if (elapsedMs >= STAGE_BUDGET_MS)
      throw new Error(
        `${stage.name} took ${Math.round(elapsedMs)} ms, over the stage budget of ${STAGE_BUDGET_MS} ms\n${text}`,
      );
    return { spawn, text };
  }

  function growDisplayPastSourceLimit(): void {
    const displayPath = join(ws, "packages/app/src/display.ts");
    const original = readFileSync(displayPath, "utf8");
    const padding = Array.from({ length: 1005 }, (_, i) => `// line ${i}`);
    writeFileSync(displayPath, `${original}\n${padding.join("\n")}\n`);
  }

  function runChangedOnlyRatchet(
    stageEnv?: Record<string, string | undefined>,
  ) {
    const run = gateRun(false, undefined, ws, DISPATCHED_DRIVE);
    expect(run.dispatch).toBe(true);
    const ratchetStage = run.stages.find(
      (s) => s.name === "bun run quality --changed-only",
    );
    expect(ratchetStage).toBeDefined();
    if (!ratchetStage || !("command" in ratchetStage))
      throw new Error("expected changed-only ratchet command stage");
    return runStageCaptured(ratchetStage, stageEnv);
  }

  beforeAll(
    async () => {
      const startedAt = performance.now();
      const scratch = realpathSync.native(
        mkdtempSync(join(tmpdir(), "jig-dispatch-ws-")),
      );
      scratchDirs.push(scratch);
      ws = join(scratch, "ws");
      mkdirSync(ws);
      copyWorkspace(repoRoot, ws);
      // Add the configuration and ratchet wiring a dispatched run reads.
      cpSync(join(repoRoot, ".config/jig.yaml"), join(ws, ".config/jig.yaml"));
      cpSync(join(repoRoot, ".fallowrc.jsonc"), join(ws, ".fallowrc.jsonc"));
      mkdirSync(join(ws, "tools/quality"), { recursive: true });
      cpSync(
        join(repoRoot, "tools/quality/ratchet.jsonc"),
        join(ws, "tools/quality/ratchet.jsonc"),
      );
      mkdirSync(join(ws, "scripts"), { recursive: true });
      for (const script of ["audit.ts", "generate-protocol.ts"])
        cpSync(join(repoRoot, "scripts", script), join(ws, "scripts", script));
      symlinkSync(join(repoRoot, "modules"), join(ws, "modules"), "dir");
      writeFileSync(
        join(ws, ".git/info/exclude"),
        `${readFileSync(join(ws, ".git/info/exclude"), "utf8")}/modules\n`,
      );
      commitAll(ws, "add dispatched gate config");
      runGit(ws, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
      // Warm the package build once so subsequent single-package runs measure
      // the real incremental developer loop.
      await warmPackages(
        ws,
        SCRATCH_HOOK_TIMEOUT_MS -
          SCRATCH_REPORT_RESERVE_MS -
          (performance.now() - startedAt),
      );
    },
    { timeout: SCRATCH_HOOK_TIMEOUT_MS },
  );

  test.concurrent.each([
    {
      deadline: "package runner's",
      budgetMs: 60_000,
      commandMs: 8_000,
      reports: [
        "Error: warm scratch packages: expected exit 0, got 2\n",
        "turbo did not finish within its time limit",
        STALL_MARK,
      ],
    },
    {
      deadline: "outer",
      budgetMs: 10_000,
      commandMs: 60_000,
      reports: ["stopped at the outer deadline of 10000 ms"],
    },
  ])(
    "a stalled warm-up ends at the $deadline deadline, says so and leaves no task running",
    async ({ budgetMs, commandMs, reports }) => {
      const copy = scratchWorkspace(repoRoot, "jig-dispatch-stall-");
      scratchDirs.push(copy.scratch);
      const pids = join(copy.scratch, "pids");
      writeFixture(copy.ws, "tools/packages/task.ts", stalledTask(pids));
      // Start the stall as the protocol's generate task. Running the real
      // generator first can spend the deadline before the stall begins.
      const protocolManifest = join(copy.ws, "packages/protocol/package.json");
      const protocol = JSON.parse(readFileSync(protocolManifest, "utf8")) as {
        scripts: { generate: string };
      };
      protocol.scripts.generate = "bun ../../tools/packages/task.ts generate";
      writeFileSync(protocolManifest, JSON.stringify(protocol));
      commitAll(copy.ws, "stall every package task");

      const failure = await warmPackages(copy.ws, budgetMs, {
        commandMs,
        env: { ...process.env, GITHUB_ACTIONS: "true" },
      }).then(
        () => "the warm-up passed",
        (error: unknown) => String(error),
      );
      if (!existsSync(pids))
        throw new Error(`Stalled task recorded no PIDs.\n${failure}`);
      // The helper reaps the remaining pipe holders before reporting this.
      expect(failure).not.toContain(
        "output streams stayed open past drain grace",
      );
      for (const report of reports) expect(failure).toContain(report);

      const started = readFileSync(pids, "utf8")
        .trim()
        .split("\n")
        .flatMap((record) => {
          const pair = record.split(/\s+/).map(Number);
          expect(pair).toHaveLength(2);
          expect(
            pair.every((pid) => Number.isSafeInteger(pid) && pid > 0),
          ).toBe(true);
          expect(new Set(pair).size).toBe(2);
          return pair;
        });
      const deadline = performance.now() + 5_000;
      let running = started;
      while (running.length > 0 && performance.now() < deadline) {
        const live = await Promise.all(
          running.map(async (pid) => (await identityOf(pid)) !== null),
        );
        running = running.filter((_, i) => live[i]);
        if (running.length > 0) await Bun.sleep(50);
      }
      expect(running).toEqual([]);
      removeInBackground(copy.scratch);
    },
    // Let fixture setup, the longest watchdog and its cleanup all finish.
    120_000,
  );

  test(
    "dispatched run on a package change runs the package gate and fails on a dropped replay obligation within the stage budget",
    async () => {
      resetToMain("dropped-obligation");
      const mapPath = join(ws, "packages/boundaries.json");
      const doc = JSON.parse(readFileSync(mapPath, "utf8")) as Record<
        string,
        unknown
      >;
      doc.obligations = [];
      writeFileSync(mapPath, `${JSON.stringify(doc, null, 2)}\n`);
      commitAll(ws, "drop a replay obligation");

      const sel = dispatchSelection(ws);
      expect(sel.packages).toBe(true);
      const run = gateRun(false, undefined, ws, LAUNCH);
      expect(run.dispatch).toBe(true);
      const pkgStage = run.stages.find((s) => s.name === "bun run packages");
      expect(pkgStage).toBeDefined();
      expect(omittedDispatchChecks(run.stages)).not.toContain(
        "bun run packages",
      );
      if (!pkgStage || !("command" in pkgStage))
        throw new Error("expected packages command stage");

      const res = runStageCaptured(pkgStage);
      expectSpawnExit(res.spawn, 1, "dropped replay obligation");
      expect(res.text).toContain("[obligation-removed]");
    },
    STAGE_TEST_TIMEOUT_MS,
  );

  test(
    "dispatched run on a package change fails on an illegal cross-boundary import into plugin code within the stage budget",
    async () => {
      resetToMain("illegal-import");
      const displayPath = join(ws, "packages/app/src/display.ts");
      const original = readFileSync(displayPath, "utf8");
      writeFileSync(
        displayPath,
        `import "../../../plugin/shared/errors.ts";\n${original}`,
      );
      commitAll(ws, "add an illegal cross-boundary import");

      const run = gateRun(false, undefined, ws, LAUNCH);
      const pkgStage = run.stages.find((s) => s.name === "bun run packages");
      expect(pkgStage).toBeDefined();
      if (!pkgStage || !("command" in pkgStage))
        throw new Error("expected packages command stage");

      const res = runStageCaptured(pkgStage);
      expectSpawnExit(res.spawn, 1, "illegal cross-boundary import");
      expect(res.text).toContain("packages: selected @jig/app");
      expect(res.text).toContain("plugin/shared/errors.ts");
      expect(res.text).not.toContain("[obligation-removed]");
    },
    STAGE_TEST_TIMEOUT_MS,
  );

  test(
    "dispatched package gate catches an uncommitted illegal cross-boundary import",
    async () => {
      resetToMain("uncommitted-illegal-import");
      const displayPath = join(ws, "packages/app/src/display.ts");
      const original = readFileSync(displayPath, "utf8");
      writeFileSync(
        displayPath,
        `import "../../../plugin/shared/errors.ts";\n${original}`,
      );

      const selection = dispatchSelection(ws);
      expect(selection.packages).toBe(true);
      expect(selection.changed).toContain("packages/app/src/display.ts");

      const run = gateRun(false, undefined, ws, LAUNCH);
      expect(run.dispatch).toBe(true);
      const pkgStage = run.stages.find((s) => s.name === "bun run packages");
      expect(pkgStage).toBeDefined();
      if (!pkgStage || !("command" in pkgStage))
        throw new Error("expected packages command stage");

      const res = runStageCaptured(pkgStage, cleanLockEnv());
      expectSpawnExit(
        res.spawn,
        1,
        "uncommitted illegal cross-boundary import",
      );
      expect(res.text).toContain("packages: selected @jig/app");
      expect(res.text).toContain("plugin/shared/errors.ts");
    },
    STAGE_TEST_TIMEOUT_MS,
  );

  test(
    "dispatched run fails locally on a source-size breach within the stage budget (#3545, #3366)",
    async () => {
      resetToMain("source-size-breach");
      growDisplayPastSourceLimit();
      commitAll(ws, "grow display.ts past the source-size limit");

      const res = runChangedOnlyRatchet();
      expectSpawnExit(res.spawn, 1, "source-size breach");
      expect(res.text).toContain("source-size excess-lines");
      expect(res.text).toContain("packages/app/src/display.ts");
    },
    STAGE_TEST_TIMEOUT_MS,
  );

  test(
    "changed-file ratchet catches uncommitted source-size growth",
    async () => {
      resetToMain("uncommitted-source-size-breach");
      growDisplayPastSourceLimit();

      const res = runChangedOnlyRatchet(cleanLockEnv());
      expectSpawnExit(res.spawn, 1, "uncommitted source-size breach");
      expect(res.text).toContain("source-size excess-lines");
      expect(res.text).toContain("packages/app/src/display.ts");
    },
    STAGE_TEST_TIMEOUT_MS,
  );

  test(
    "dispatched drive round fails locally on an audit finding (#3366)",
    async () => {
      resetToMain("audit-finding");
      const displayPath = join(ws, "packages/app/src/display.ts");
      const branches = Array.from(
        { length: 30 },
        (_, i) => `if (value === ${i}) return "${i}";`,
      ).join("\n");
      writeFileSync(
        displayPath,
        `${readFileSync(displayPath, "utf8")}\nexport function complexDisplay(value: number): string {\n${branches}\nreturn "";\n}\n`,
      );
      commitAll(ws, "add a complex display function");

      const run = gateRun(false, undefined, ws, DISPATCHED_DRIVE);
      expect(run.dispatch).toBe(true);
      const auditStage = run.stages.find((s) => s.name === "bun run audit");
      expect(auditStage).toBeDefined();
      if (!auditStage || !("command" in auditStage))
        throw new Error("expected audit command stage");

      const res = runStageCaptured(auditStage);
      expectSpawnExit(res.spawn, 1, "audit finding");
      expect(res.text).toContain("complexDisplay");
    },
    STAGE_TEST_TIMEOUT_MS,
  );

  test(
    "audit stage catches an uncommitted audit finding",
    async () => {
      resetToMain("uncommitted-audit-finding");
      const displayPath = join(ws, "packages/app/src/display.ts");
      const branches = Array.from(
        { length: 30 },
        (_, i) => `if (value === ${i}) return "${i}";`,
      ).join("\n");
      writeFileSync(
        displayPath,
        `${readFileSync(displayPath, "utf8")}\nexport function complexDisplay(value: number): string {\n${branches}\nreturn "";\n}\n`,
      );

      const run = gateRun(false, undefined, ws, DISPATCHED_DRIVE);
      expect(run.dispatch).toBe(true);
      const auditStage = run.stages.find((s) => s.name === "bun run audit");
      expect(auditStage).toBeDefined();
      if (!auditStage || !("command" in auditStage))
        throw new Error("expected audit command stage");

      const res = runStageCaptured(auditStage, cleanLockEnv());
      expectSpawnExit(res.spawn, 1, "uncommitted audit finding");
      expect(res.text).toContain("complexDisplay");
    },
    STAGE_TEST_TIMEOUT_MS,
  );
});
