// Acceptance coverage for dispatched gates (#3545, #3366):
// - package gate on package/toolchain changes (catches dropped replay
//   obligation and illegal cross-boundary import locally in under 5 s);
// - changed-file ratchet (catches source-size growth locally in under 5 s);
// - audit finding caught locally in a dispatched round (#3366);
// - multi-hop test reach selection (2+ imports) under the cap;
// - bounded parallel workers (> 1 when multiple files) holding a worker-sized
//   share of the host's test lock.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expectSpawnExit } from "../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../lib/test-helpers/windows-skip.ts";
import { identityOf } from "../lib/test-reap-children.ts";
import { git as runGit } from "../tools/plugin/artifact.ts";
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
const UNDER_5S_MS = 5_000;
// The five-second budget is a developer-machine measure; a shared CI runner
// carries other jobs' load, so its bound is looser and only checks that a
// stage completes rather than waiting on something.
const STAGE_BUDGET_MS = process.env.CI ? 30_000 : UNDER_5S_MS;
// The scratch build is a full package build, not the incremental work the
// stage budgets measure: it outlives Bun's five-second hook deadline under
// CPU contention. The warm-up gets what the workspace preparation leaves of
// the hook's deadline, less a reserve for ending it and reporting.
const SCRATCH_HOOK_TIMEOUT_MS = 480_000;
const SCRATCH_REPORT_RESERVE_MS = 30_000;
// How long the package runner may take to end its trees once terminated.
const WARM_KILL_GRACE_MS = 10_000;

const scratchDirs: string[] = [];
afterAll(() => {
  for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true });
});

function writeFixture(root: string, path: string, text: string): void {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

/**
 * Build every package of the workspace copy `ws` within `budgetMs`. The
 * package runner's own deadline is the primary one: it ends Turborepo with
 * its tasks and prints what they wrote. The runner starts Turborepo twice (the
 * plan, then the run), so each start gets two fifths of the budget and the
 * runner's own work the rest. A runner that still outlives the budget is
 * terminated, which also ends its trees, and is killed only when it does not
 * answer: a kill first would leave Turborepo running.
 */
async function warmPackages(
  ws: string,
  budgetMs: number,
  {
    commandMs = budgetMs * 0.4,
    env = process.env,
  }: { commandMs?: number; env?: Record<string, string | undefined> } = {},
): Promise<void> {
  if (budgetMs <= 0)
    throw new Error("the scratch preparation left no time to warm packages");
  // The script itself, not `bun run packages`: the signal must reach it.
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
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  let label = "warm scratch packages";
  let kill: ReturnType<typeof setTimeout> | undefined;
  const terminate = setTimeout(() => {
    label += ` (stopped at the outer deadline of ${budgetMs} ms)`;
    warm.kill("SIGTERM");
    kill = setTimeout(() => warm.kill("SIGKILL"), WARM_KILL_GRACE_MS);
  }, budgetMs);
  try {
    const [stdout, stderr] = await Promise.all([
      new Response(warm.stdout).text(),
      new Response(warm.stderr).text(),
      warm.exited,
    ]);
    expectSpawnExit({ exitCode: warm.exitCode, stdout, stderr }, 0, label);
  } finally {
    clearTimeout(terminate);
    clearTimeout(kill);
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
    return {
      spawn,
      text: `${spawn.stdout.toString()}${spawn.stderr.toString()}`,
      elapsedMs: performance.now() - t0,
    };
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
      cpSync(join(repoRoot, "scripts/audit.ts"), join(ws, "scripts/audit.ts"));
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
      reports: ["turbo did not finish within its time limit", STALL_MARK],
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
      commitAll(copy.ws, "stall every package task");

      const failure = await warmPackages(copy.ws, budgetMs, {
        commandMs,
        env: { ...process.env, GITHUB_ACTIONS: "true" },
      }).then(
        () => "the warm-up passed",
        (error: unknown) => String(error),
      );
      for (const report of reports) expect(failure).toContain(report);

      const started = readFileSync(pids, "utf8").trim().split(/\s+/);
      expect(started.length).toBeGreaterThanOrEqual(2);
      const deadline = performance.now() + 5_000;
      let running = started;
      while (running.length > 0 && performance.now() < deadline) {
        const live = await Promise.all(
          running.map(async (pid) => (await identityOf(Number(pid))) !== null),
        );
        running = running.filter((_, i) => live[i]);
        if (running.length > 0) await Bun.sleep(50);
      }
      expect(running).toEqual([]);
    },
    60_000,
  );

  test("dispatched run on a package change runs the package gate and fails on a dropped replay obligation in under 5 s", async () => {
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
    expect(omittedDispatchChecks(run.stages)).not.toContain("bun run packages");
    if (!pkgStage || !("command" in pkgStage))
      throw new Error("expected packages command stage");

    const res = runStageCaptured(pkgStage);
    expectSpawnExit(res.spawn, 1, "dropped replay obligation");
    expect(res.text).toContain("[obligation-removed]");
    expect(res.elapsedMs).toBeLessThan(STAGE_BUDGET_MS);
  });

  test("dispatched run on a package change fails on an illegal cross-boundary import into plugin code in under 5 s", async () => {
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
    expect(res.elapsedMs).toBeLessThan(STAGE_BUDGET_MS);
  });

  test("dispatched package gate catches an uncommitted illegal cross-boundary import", async () => {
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
    expectSpawnExit(res.spawn, 1, "uncommitted illegal cross-boundary import");
    expect(res.text).toContain("packages: selected @jig/app");
    expect(res.text).toContain("plugin/shared/errors.ts");
    expect(res.elapsedMs).toBeLessThan(STAGE_BUDGET_MS);
  });

  test("dispatched run fails locally on a source-size breach in under 5 s (#3545, #3366)", async () => {
    resetToMain("source-size-breach");
    growDisplayPastSourceLimit();
    commitAll(ws, "grow display.ts past the source-size limit");

    const res = runChangedOnlyRatchet();
    expectSpawnExit(res.spawn, 1, "source-size breach");
    expect(res.text).toContain("source-size excess-lines");
    expect(res.text).toContain("packages/app/src/display.ts");
    expect(res.elapsedMs).toBeLessThan(STAGE_BUDGET_MS);
  });

  test("changed-file ratchet catches uncommitted source-size growth", async () => {
    resetToMain("uncommitted-source-size-breach");
    growDisplayPastSourceLimit();

    const res = runChangedOnlyRatchet(cleanLockEnv());
    expectSpawnExit(res.spawn, 1, "uncommitted source-size breach");
    expect(res.text).toContain("source-size excess-lines");
    expect(res.text).toContain("packages/app/src/display.ts");
    expect(res.elapsedMs).toBeLessThan(STAGE_BUDGET_MS);
  });

  test("dispatched drive round fails locally on an audit finding (#3366)", async () => {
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
  });

  test("audit stage catches an uncommitted audit finding", async () => {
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
  });
});
